import { z } from 'zod';
import Stripe from 'stripe';
import { router, protectedProcedure } from '../_core/trpc.js';
import { getUserCreditHistory, updateUserCredits, updateStripeCustomerId } from '../db.js';
import { TRPCError } from '@trpc/server';
import { sendCreditLowWarning } from '../services/emailService.js';

// Initialize Stripe - FIX: Use correct API version
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '', {
  apiVersion: '2024-12-18.acacia',
});

// Credit package pricing
const CREDIT_PACKAGES = {
  '10': { credits: 10, price: 500, priceId: process.env.STRIPE_PRICE_ID_10_CREDITS }, // $5
  '50': { credits: 50, price: 2000, priceId: process.env.STRIPE_PRICE_ID_50_CREDITS }, // $20
  '100': { credits: 100, price: 3500, priceId: process.env.STRIPE_PRICE_ID_100_CREDITS }, // $35
};

/**
 * CREDITS ROUTER
 * Manages user credits, purchases, and transaction history
 */
export const creditsRouter = router({
  /**
   * Get current user's credit balance
   */
  getBalance: protectedProcedure.query(async ({ ctx }) => {
    return {
      credits: ctx.user.credits,
      plan: ctx.user.plan,
      referralCreditsEarned: ctx.user.referralCreditsEarned || 0,
    };
  }),

  /**
   * Get credit transaction history
   */
  getHistory: protectedProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(100).default(50),
      })
    )
    .query(async ({ ctx, input }) => {
      const transactions = await getUserCreditHistory(ctx.user.id, input.limit);

      return {
        transactions,
        currentBalance: ctx.user.credits,
      };
    }),

  /**
   * Get available credit packages for purchase
   */
  getPackages: protectedProcedure.query(() => {
    return Object.entries(CREDIT_PACKAGES).map(([key, pkg]) => ({
      id: key,
      credits: pkg.credits,
      price: pkg.price / 100, // Convert cents to dollars
      pricePerCredit: (pkg.price / pkg.credits / 100).toFixed(2),
      savings:
        key !== '10'
          ? `Save ${Math.round((1 - pkg.price / pkg.credits / (CREDIT_PACKAGES['10'].price / 10)) * 100)}%`
          : null,
    }));
  }),

  /**
   * Create Stripe checkout session for credit purchase
   */
  createCheckoutSession: protectedProcedure
    .input(
      z.object({
        packageId: z.enum(['10', '50', '100']),
        successUrl: z.string().url(),
        cancelUrl: z.string().url(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const pkg = CREDIT_PACKAGES[input.packageId];

      if (!pkg || !pkg.priceId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid credit package',
        });
      }

      try {
        // Get or create Stripe customer
        let customerId = ctx.user.stripeCustomerId;

        if (!customerId) {
          const customer = await stripe.customers.create({
            email: ctx.user.email,
            name: ctx.user.name || undefined,
            metadata: {
              userId: ctx.user.id,
            },
          });

          customerId = customer.id;
          await updateStripeCustomerId(ctx.user.id, customerId);
        }

        // Create checkout session
        const session = await stripe.checkout.sessions.create({
          customer: customerId,
          mode: 'payment',
          line_items: [
            {
              price: pkg.priceId,
              quantity: 1,
            },
          ],
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
          metadata: {
            userId: ctx.user.id,
            credits: pkg.credits.toString(),
            packageId: input.packageId,
          },
        });

        return {
          sessionId: session.id,
          url: session.url,
        };
      } catch (error: any) {
        console.error('Stripe checkout error:', error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create checkout session',
          cause: error,
        });
      }
    }),

  /**
   * Create Stripe payment intent for direct payment
   */
  createPaymentIntent: protectedProcedure
    .input(
      z.object({
        packageId: z.enum(['10', '50', '100']),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const pkg = CREDIT_PACKAGES[input.packageId];

      if (!pkg) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid credit package',
        });
      }

      try {
        // Get or create Stripe customer
        let customerId = ctx.user.stripeCustomerId;

        if (!customerId) {
          const customer = await stripe.customers.create({
            email: ctx.user.email,
            name: ctx.user.name || undefined,
            metadata: {
              userId: ctx.user.id,
            },
          });

          customerId = customer.id;
          await updateStripeCustomerId(ctx.user.id, customerId);
        }

        // Create payment intent
        const paymentIntent = await stripe.paymentIntents.create({
          amount: pkg.price,
          currency: 'usd',
          customer: customerId,
          metadata: {
            userId: ctx.user.id,
            credits: pkg.credits.toString(),
            packageId: input.packageId,
          },
          description: `${pkg.credits} credits for Infinity Creators`,
        });

        return {
          clientSecret: paymentIntent.client_secret,
          amount: pkg.price,
          credits: pkg.credits,
        };
      } catch (error: any) {
        console.error('Payment intent error:', error);
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create payment intent',
          cause: error,
        });
      }
    }),

  /**
   * Admin: Manually add credits to user (for promotions, refunds, etc.)
   */
  addBonusCredits: protectedProcedure
    .input(
      z.object({
        amount: z.number().min(1).max(1000),
        reason: z.string().min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const newBalance = await updateUserCredits(
          ctx.user.id,
          input.amount,
          'bonus',
          input.reason
        );

        return {
          success: true,
          newBalance,
          creditsAdded: input.amount,
        };
      } catch (error: any) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to add bonus credits',
          cause: error,
        });
      }
    }),

  /**
   * Check if user needs credit warning (low balance)
   */
  checkLowCredits: protectedProcedure.query(async ({ ctx }) => {
    const LOW_CREDIT_THRESHOLD = 3;

    if (ctx.user.credits <= LOW_CREDIT_THRESHOLD && ctx.user.credits > 0) {
      try {
        await sendCreditLowWarning(ctx.user.email, ctx.user.name || 'User', ctx.user.credits);
      } catch (error) {
        console.error('Failed to send low credit warning:', error);
      }

      return {
        isLow: true,
        credits: ctx.user.credits,
        message: `You have ${ctx.user.credits} credit(s) remaining. Purchase more to continue generating scripts.`,
      };
    }

    return {
      isLow: false,
      credits: ctx.user.credits,
    };
  }),

  /**
   * Get credit statistics for user
   */
  getStats: protectedProcedure.query(async ({ ctx }) => {
    const { db, schema } = await import('../db.js');
    const { eq, sql } = await import('drizzle-orm');

    // Get total credits earned
    const [earnedStats] = await db
      .select({
        totalEarned: sql<number>`SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END)`,
        totalSpent: sql<number>`SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END)`,
        totalTransactions: sql<number>`COUNT(*)`,
      })
      .from(schema.creditsTransactions)
      .where(eq(schema.creditsTransactions.userId, ctx.user.id));

    // Get generation count
    const [genStats] = await db
      .select({
        totalGenerations: sql<number>`COUNT(*)`,
        successfulGenerations: sql<number>`SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END)`,
      })
      .from(schema.generationLogs)
      .where(eq(schema.generationLogs.userId, ctx.user.id));

    return {
      currentBalance: ctx.user.credits,
      totalEarned: Number(earnedStats?.totalEarned || 0),
      totalSpent: Number(earnedStats?.totalSpent || 0),
      totalTransactions: Number(earnedStats?.totalTransactions || 0),
      totalGenerations: Number(genStats?.totalGenerations || 0),
      successfulGenerations: Number(genStats?.successfulGenerations || 0),
      referralCreditsEarned: ctx.user.referralCreditsEarned || 0,
    };
  }),
});

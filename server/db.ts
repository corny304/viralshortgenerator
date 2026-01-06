import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import * as schema from '../drizzle/schema.js';

// Database connection configuration
const connection = await mysql.createConnection({
  uri: process.env.DATABASE_URL,
});

export const db = drizzle(connection, { schema, mode: 'default' });

/**
 * CRITICAL: Generate unique referral code for new users
 */
function generateReferralCode(): string {
  return nanoid(10).toUpperCase();
}

/**
 * CRITICAL: Create new user with 10 FREE CREDITS
 * This function ensures every new user starts with 10 credits
 */
export async function createUser(data: {
  email: string;
  name?: string;
  openId?: string;
  passwordHash?: string;
  referredBy?: string;
}) {
  const userId = nanoid();
  const referralCode = generateReferralCode();

  // CRITICAL: New users get 10 credits by default (defined in schema)
  await db.insert(schema.users).values({
    id: userId,
    email: data.email,
    name: data.name,
    openId: data.openId,
    passwordHash: data.passwordHash,
    referralCode,
    referredBy: data.referredBy,
    credits: 10, // EXPLICIT: 10 free credits for new users
  });

  // Log the initial credit grant
  await logCreditTransaction({
    userId,
    amount: 10,
    type: 'bonus',
    description: '10 free credits for new user signup',
    balanceBefore: 0,
    balanceAfter: 10,
  });

  // If user was referred, award referrer with 5 credits
  if (data.referredBy) {
    await processReferralReward(data.referredBy, userId);
  }

  return getUserById(userId);
}

/**
 * Process referral reward: Give referrer 5 credits when someone signs up
 */
async function processReferralReward(referralCode: string, newUserId: string) {
  try {
    // Find the referrer by referral code
    const [referrer] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.referralCode, referralCode))
      .limit(1);

    if (!referrer) {
      console.warn(`Referral code ${referralCode} not found`);
      return;
    }

    // Award 5 credits to referrer
    const REFERRAL_BONUS = 5;
    const newBalance = referrer.credits + REFERRAL_BONUS;

    await db
      .update(schema.users)
      .set({
        credits: newBalance,
        referralCreditsEarned: (referrer.referralCreditsEarned || 0) + REFERRAL_BONUS,
      })
      .where(eq(schema.users.id, referrer.id));

    // Log referral transaction
    await logCreditTransaction({
      userId: referrer.id,
      amount: REFERRAL_BONUS,
      type: 'referral',
      description: `Referral bonus for inviting new user`,
      balanceBefore: referrer.credits,
      balanceAfter: newBalance,
      relatedId: newUserId,
    });

    // Create referral record
    await db.insert(schema.referrals).values({
      id: nanoid(),
      referrerId: referrer.id,
      referredUserId: newUserId,
      creditsAwarded: REFERRAL_BONUS,
      rewardClaimed: true,
    });

    console.log(`✅ Awarded ${REFERRAL_BONUS} credits to referrer ${referrer.id}`);
  } catch (error) {
    console.error('Error processing referral reward:', error);
  }
}

/**
 * Get user by ID
 */
export async function getUserById(userId: string) {
  const [user] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);

  return user;
}

/**
 * Get user by email
 */
export async function getUserByEmail(email: string) {
  const [user] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, email))
    .limit(1);

  return user;
}

/**
 * Get user by OpenID (for OAuth)
 */
export async function getUserByOpenId(openId: string) {
  const [user] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.openId, openId))
    .limit(1);

  return user;
}

/**
 * Update user credits (with transaction logging)
 */
export async function updateUserCredits(
  userId: string,
  amount: number,
  type: string,
  description: string,
  relatedId?: string
) {
  const user = await getUserById(userId);

  if (!user) {
    throw new Error('User not found');
  }

  const newBalance = user.credits + amount;

  if (newBalance < 0) {
    throw new Error('Insufficient credits');
  }

  // Update user credits
  await db
    .update(schema.users)
    .set({ credits: newBalance })
    .where(eq(schema.users.id, userId));

  // Log transaction
  await logCreditTransaction({
    userId,
    amount,
    type,
    description,
    balanceBefore: user.credits,
    balanceAfter: newBalance,
    relatedId,
  });

  return newBalance;
}

/**
 * Log credit transaction for audit trail
 */
export async function logCreditTransaction(data: {
  userId: string;
  amount: number;
  type: string;
  description: string;
  balanceBefore: number;
  balanceAfter: number;
  relatedId?: string;
}) {
  await db.insert(schema.creditsTransactions).values({
    id: nanoid(),
    ...data,
  });
}

/**
 * Deduct credits for script generation
 */
export async function deductCreditsForGeneration(userId: string, generationId: string) {
  return await updateUserCredits(
    userId,
    -1, // Deduct 1 credit per generation
    'generation',
    'AI script generation',
    generationId
  );
}

/**
 * Add credits from purchase
 */
export async function addCreditsFromPurchase(
  userId: string,
  credits: number,
  purchaseId: string
) {
  return await updateUserCredits(
    userId,
    credits,
    'purchase',
    `Purchased ${credits} credits`,
    purchaseId
  );
}

/**
 * Add credits from subscription renewal
 */
export async function addCreditsFromSubscription(
  userId: string,
  plan: string,
  subscriptionId: string
) {
  // Pro plan: 100 credits/month
  // Agency plan: 300 credits/month
  const creditsMap: Record<string, number> = {
    pro: 100,
    agency: 300,
  };

  const credits = creditsMap[plan] || 0;

  if (credits > 0) {
    return await updateUserCredits(
      userId,
      credits,
      'subscription',
      `${plan.charAt(0).toUpperCase() + plan.slice(1)} plan monthly credits`,
      subscriptionId
    );
  }
}

/**
 * Get user's credit transaction history
 */
export async function getUserCreditHistory(userId: string, limit = 50) {
  return await db
    .select()
    .from(schema.creditsTransactions)
    .where(eq(schema.creditsTransactions.userId, userId))
    .orderBy(schema.creditsTransactions.createdAt)
    .limit(limit);
}

/**
 * Update user's Stripe customer ID
 */
export async function updateStripeCustomerId(userId: string, stripeCustomerId: string) {
  await db
    .update(schema.users)
    .set({ stripeCustomerId })
    .where(eq(schema.users.id, userId));
}

/**
 * Update user's subscription plan
 */
export async function updateUserPlan(
  userId: string,
  plan: string,
  planExpiresAt?: Date
) {
  await db
    .update(schema.users)
    .set({ plan, planExpiresAt })
    .where(eq(schema.users.id, userId));
}

/**
 * Create subscription record
 */
export async function createSubscription(data: {
  userId: string;
  stripeSubscriptionId: string;
  stripePriceId: string;
  plan: string;
  status: string;
  amount: string;
  currency: string;
  interval: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
}) {
  const subscriptionId = nanoid();

  await db.insert(schema.subscriptions).values({
    id: subscriptionId,
    ...data,
  });

  // FIX: Use data.userId instead of undefined userId
  await addCreditsFromSubscription(data.userId, data.plan, subscriptionId);

  return subscriptionId;
}

/**
 * Log AI generation
 */
export async function logGeneration(data: {
  userId: string;
  templateId?: string;
  prompt?: string;
  niche?: string;
  tone?: string;
  duration?: number;
  script?: string;
  hookIdeas?: string[];
  cta?: string;
  hashtags?: string[];
  model?: string;
  tokensUsed?: number;
  generationTime?: number;
  status?: string;
  errorMessage?: string;
}) {
  const generationId = nanoid();

  await db.insert(schema.generationLogs).values({
    id: generationId,
    userId: data.userId,
    templateId: data.templateId,
    prompt: data.prompt,
    niche: data.niche,
    tone: data.tone,
    duration: data.duration,
    script: data.script,
    hookIdeas: data.hookIdeas ? JSON.stringify(data.hookIdeas) : null,
    cta: data.cta,
    hashtags: data.hashtags ? JSON.stringify(data.hashtags) : null,
    model: data.model,
    tokensUsed: data.tokensUsed,
    generationTime: data.generationTime,
    status: data.status,
    errorMessage: data.errorMessage,
  });

  return generationId;
}

// Export database connection for direct use if needed
export { schema };

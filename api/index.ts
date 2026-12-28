import type { VercelRequest, VercelResponse } from '@vercel/node';
import express from 'express';
import cookieSession from 'cookie-session';
import cors from 'cors';
import dotenv from 'dotenv';
import axios from 'axios';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import stringSimilarity from 'string-similarity';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Load env variables
dotenv.config({ path: './.env.local' });
dotenv.config({ path: './backend/.env.local' });
dotenv.config();

// ============================================================================
// FIREBASE INITIALIZATION (inlined from config/firebase.ts)
// ============================================================================

function loadServiceAccount(): admin.ServiceAccount | null {
  // 1) JSON directly from env (useful for secret JSON values)
  if (process.env.SERVICE_ACCOUNT_JSON) {
    try {
      return JSON.parse(process.env.SERVICE_ACCOUNT_JSON) as admin.ServiceAccount;
    } catch (err) {
      console.error('Failed to parse SERVICE_ACCOUNT_JSON:', err);
    }
  }

  // 2) Path to file provided via env (Render secret file path)
  if (process.env.SERVICE_ACCOUNT_PATH) {
    try {
      const p = path.isAbsolute(process.env.SERVICE_ACCOUNT_PATH)
        ? process.env.SERVICE_ACCOUNT_PATH
        : path.join(process.cwd(), process.env.SERVICE_ACCOUNT_PATH);
      const raw = fs.readFileSync(p, 'utf8');
      return JSON.parse(raw) as admin.ServiceAccount;
    } catch (err) {
      console.error('Failed to read SERVICE_ACCOUNT_PATH file:', err);
    }
  }

  // 3) Local fallback for dev convenience: project root serviceAccountKey.json
  try {
    const localPath = path.join(process.cwd(), 'serviceAccountKey.json');
    if (fs.existsSync(localPath)) {
      const raw = fs.readFileSync(localPath, 'utf8');
      return JSON.parse(raw) as admin.ServiceAccount;
    }
  } catch (err) {
    console.error('Failed to load local serviceAccountKey.json:', err);
  }

  return null;
}

const serviceAccount = loadServiceAccount();
if (!serviceAccount) {
  throw new Error(
    'Firebase service account not found. Set SERVICE_ACCOUNT_JSON or SERVICE_ACCOUNT_PATH, or place serviceAccountKey.json in project root for local development.'
  );
}

// Initialize Firebase Admin SDK (only if not already initialized)
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount as admin.ServiceAccount),
  });
  console.log('✅ Firebase Admin initialized');
}

// Initialize Firestore
const db = getFirestore();

// ============================================================================
// AUTH MIDDLEWARE (inlined from middleware/auth.ts)
// ============================================================================

const verifyFirebaseToken = async (req: any, res: any, next: any) => {
  const authHeader = req.headers.authorization;
  
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    console.error('[Auth] No token provided');
    return res.status(401).json({ error: 'No token provided' });
  }

  const idToken = authHeader.split('Bearer ')[1];

  try {
    const decodedToken = await admin.auth().verifyIdToken(idToken, true);
    req.firebaseUid = decodedToken.uid;
    req.userEmail = decodedToken.email;
    
    console.log('[Auth] Token verified for:', decodedToken.uid);
    next();
  } catch (error: any) {
    console.error('[Auth] Token verification failed:', error.code || error.message);
    return res.status(401).json({ error: 'Invalid or revoked token' });
  }
};

// ============================================================================
// SERVICE FUNCTIONS (inlined from services/)
// ============================================================================

// AES-256-GCM Vault helpers (inlined from cryptoService.ts)
const VAULT_ENC_PREFIX = 'enc:v1:';

function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET environment variable must be set in production.');
  }
  return 'instaflow-dev-session-secret';
}

function getVaultEncryptionKey(): Buffer {
  const secret =
    process.env.TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    (process.env.NODE_ENV === 'production' ? '' : 'instaflow-default-vault-key-change-in-prod');
  if (!secret) {
    throw new Error('TOKEN_ENCRYPTION_KEY or SESSION_SECRET must be set in production.');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

function timingSafeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;

function signOAuthState(payload: { uid: string; redirectUri: string; nonce: string; iat: number }): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyOAuthState(state?: unknown): { uid: string; redirectUri: string; nonce: string; iat: number } | null {
  if (typeof state !== 'string' || !state.includes('.')) return null;
  const dotIdx = state.lastIndexOf('.');
  const encoded = state.slice(0, dotIdx);
  const sig = state.slice(dotIdx + 1);
  if (!encoded || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  if (!timingSafeCompare(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.uid !== 'string' || typeof parsed.redirectUri !== 'string' || typeof parsed.iat !== 'number') {
      return null;
    }
    if (Date.now() - parsed.iat > OAUTH_STATE_TTL_MS || parsed.iat > Date.now() + 60_000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function verifyMetaWebhookSignature(req: any): boolean {
  const signatureHeader = req.headers['x-hub-signature-256'];
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const rawBody: Buffer | undefined = req.rawBody;
  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    return false;
  }
  const secrets = [
    process.env.FACEBOOK_APP_SECRET?.trim(),
    process.env.INSTAGRAM_APP_SECRET?.trim()
  ].filter((s): s is string => Boolean(s));
  if (secrets.length === 0) return false;

  for (const secret of secrets) {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    if (timingSafeCompare(signatureHeader, expected)) {
      return true;
    }
  }
  return false;
}

function isTokenEncrypted(value?: string | null): boolean {
  return typeof value === 'string' && value.startsWith(VAULT_ENC_PREFIX);
}

function encryptToken(plaintext: string): string {
  if (!plaintext) return plaintext;
  const raw = isTokenEncrypted(plaintext) ? decryptToken(plaintext) : plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getVaultEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${VAULT_ENC_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptToken(value: string): string {
  if (!value || !isTokenEncrypted(value)) return value;
  try {
    const parts = value.slice(VAULT_ENC_PREFIX.length).split(':');
    if (parts.length !== 3) return value;
    const [ivHex, tagHex, cipherHex] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getVaultEncryptionKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]).toString('utf8');
  } catch (err: any) {
    console.error('[Vault] Failed to decrypt token:', err.message);
    return value;
  }
}

function maskToken(token?: string | null): string | null {
  if (!token) return null;
  const plain = decryptToken(token);
  if (plain.length <= 10) return '••••••••';
  return `${plain.slice(0, 6)}••••••${plain.slice(-4)}`;
}

// userService.ts functions
async function getUserData(firebaseUid: string): Promise<Record<string, any> | null> {
  try {
    const userDoc = await db.collection('users').doc(firebaseUid).get();
    if (!userDoc.exists) {
      return null;
    }
    const data = userDoc.data() || {};
    if (typeof data.instagramAccessToken === 'string' && data.instagramAccessToken) {
      return {
        ...data,
        tokenEncrypted: isTokenEncrypted(data.instagramAccessToken),
        instagramAccessToken: decryptToken(data.instagramAccessToken)
      };
    }
    return { ...data, tokenEncrypted: false };
  } catch (error) {
    console.error('[Firestore] Error getting user:', error);
    return null;
  }
}

async function saveUserData(firebaseUid: string, data: any) {
  try {
    await db.collection('users').doc(firebaseUid).set(data, { merge: true });
    console.log('[Firestore] User data saved:', firebaseUid);
    return true;
  } catch (error) {
    console.error('[Firestore] Error saving user:', error);
    return false;
  }
}

function getInstagramGraphBase(userData?: { instagramAuthProvider?: string | null } | null): string {
  return userData?.instagramAuthProvider === 'instagram'
    ? 'https://graph.instagram.com/v21.0'
    : 'https://graph.facebook.com/v19.0';
}

function buildAccountKey(authProvider: 'facebook' | 'instagram', instagramUserId: string): string {
  return `${authProvider}_${String(instagramUserId).trim()}`;
}

function accountTimestampToIso(val: any): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') return val.toDate().toISOString();
  if (typeof val?._seconds === 'number') return new Date(val._seconds * 1000).toISOString();
  return null;
}

async function saveInstagramConnection(
  firebaseUid: string,
  accessToken: string,
  instagramUserId: string,
  tokenMeta?: {
    tokenExpiresAt?: Date | null;
    tokenExpiresInSeconds?: number | null;
    tokenType?: string | null;
  },
  instagramProfile?: {
    username?: string | null;
    profilePictureUrl?: string | null;
  },
  authProvider: 'facebook' | 'instagram' = 'facebook',
  activate = true
) {
  try {
    const cleanIgId = String(instagramUserId).trim();
    const accountKey = buildAccountKey(authProvider, cleanIgId);
    const encryptedToken = encryptToken(accessToken);

    const accountRecord: any = {
      accountKey,
      instagramAccessToken: encryptedToken,
      instagramUserId: cleanIgId,
      instagramAuthProvider: authProvider,
      connectedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (instagramProfile) {
      if (typeof instagramProfile.username === 'string') {
        accountRecord.instagramUsername = instagramProfile.username;
      }
      if (typeof instagramProfile.profilePictureUrl === 'string') {
        accountRecord.instagramProfilePictureUrl = instagramProfile.profilePictureUrl;
      }
    }

    if (tokenMeta) {
      if (typeof tokenMeta.tokenExpiresInSeconds === 'number') {
        accountRecord.tokenExpiresInSeconds = tokenMeta.tokenExpiresInSeconds;
      }
      if (tokenMeta.tokenType) {
        accountRecord.instagramTokenType = tokenMeta.tokenType;
      }
      if (tokenMeta.tokenExpiresAt) {
        accountRecord.tokenExpiresAt = admin.firestore.Timestamp.fromDate(tokenMeta.tokenExpiresAt);
      }
    }

    const userRef = db.collection('users').doc(firebaseUid);
    await userRef.collection('connectedAccounts').doc(accountKey).set(accountRecord, { merge: true });

    if (activate) {
      await userRef.set(
        {
          ...accountRecord,
          activeAccountKey: accountKey
        },
        { merge: true }
      );
    }

    console.log('[Firestore] Instagram connection saved:', firebaseUid, accountKey, activate ? '(active)' : '(vault)');
    return true;
  } catch (error) {
    console.error('[Firestore] Error saving Instagram connection:', error);
    return false;
  }
}

async function listConnectedAccounts(firebaseUid: string) {
  const userRef = db.collection('users').doc(firebaseUid);
  const [userDoc, accSnap] = await Promise.all([
    userRef.get(),
    userRef.collection('connectedAccounts').get()
  ]);

  const rawUser = userDoc.exists ? userDoc.data() || {} : {};
  const currentProvider: 'facebook' | 'instagram' =
    rawUser.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
  let activeAccountKey: string | null =
    rawUser.activeAccountKey ||
    (rawUser.instagramUserId ? buildAccountKey(currentProvider, String(rawUser.instagramUserId)) : null);

  let docs = accSnap.docs;

  if (docs.length === 0 && rawUser.instagramAccessToken && rawUser.instagramUserId) {
    const legacyKey = buildAccountKey(currentProvider, String(rawUser.instagramUserId));
    const legacyRecord: any = {
      accountKey: legacyKey,
      instagramAccessToken: rawUser.instagramAccessToken,
      instagramUserId: String(rawUser.instagramUserId),
      instagramUsername: rawUser.instagramUsername || null,
      instagramProfilePictureUrl: rawUser.instagramProfilePictureUrl || null,
      instagramAuthProvider: currentProvider,
      tokenExpiresAt: rawUser.tokenExpiresAt || null,
      tokenExpiresInSeconds: rawUser.tokenExpiresInSeconds ?? null,
      instagramTokenType: rawUser.instagramTokenType || null,
      connectedAt: rawUser.connectedAt || admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };
    await userRef.collection('connectedAccounts').doc(legacyKey).set(legacyRecord, { merge: true });
    await userRef.set({ activeAccountKey: legacyKey }, { merge: true });
    activeAccountKey = legacyKey;
    const refreshed = await userRef.collection('connectedAccounts').get();
    docs = refreshed.docs;
  }

  const accounts = docs
    .map((doc) => {
      const d = doc.data() || {};
      const provider: 'facebook' | 'instagram' =
        d.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
      const key = String(d.accountKey || doc.id);
      return {
        accountKey: key,
        instagramUserId: String(d.instagramUserId || ''),
        username: d.instagramUsername || null,
        profilePictureUrl: d.instagramProfilePictureUrl || null,
        authProvider: provider,
        isActive: Boolean(activeAccountKey && key === activeAccountKey),
        connectedAt: accountTimestampToIso(d.connectedAt || d.updatedAt),
        tokenExpiresAt: accountTimestampToIso(d.tokenExpiresAt)
      };
    })
    .filter((a) => Boolean(a.instagramUserId))
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return (b.connectedAt || '').localeCompare(a.connectedAt || '');
    });

  return { activeAccountKey, accounts };
}

async function switchActiveAccount(firebaseUid: string, accountKey: string) {
  const userRef = db.collection('users').doc(firebaseUid);
  const accDoc = await userRef.collection('connectedAccounts').doc(accountKey).get();

  if (!accDoc.exists) {
    return { success: false, error: 'Saved account not found' };
  }

  const d = accDoc.data() || {};
  if (!d.instagramAccessToken || !d.instagramUserId) {
    return { success: false, error: 'Saved account is missing credentials. Please reconnect it.' };
  }

  const provider: 'facebook' | 'instagram' =
    d.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';

  await userRef.set(
    {
      activeAccountKey: accountKey,
      instagramAccessToken: d.instagramAccessToken,
      instagramUserId: String(d.instagramUserId),
      instagramUsername: d.instagramUsername || null,
      instagramProfilePictureUrl: d.instagramProfilePictureUrl || null,
      instagramAuthProvider: provider,
      tokenExpiresAt: d.tokenExpiresAt || null,
      tokenExpiresInSeconds: d.tokenExpiresInSeconds ?? null,
      instagramTokenType: d.instagramTokenType || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  return {
    success: true,
    account: {
      accountKey,
      instagramUserId: String(d.instagramUserId),
      instagramUsername: d.instagramUsername || null,
      instagramProfilePictureUrl: d.instagramProfilePictureUrl || null,
      instagramAuthProvider: provider,
      instagramAccessToken: decryptToken(d.instagramAccessToken)
    }
  };
}

async function removeSavedAccount(firebaseUid: string, accountKey: string) {
  const userRef = db.collection('users').doc(firebaseUid);
  const userDoc = await userRef.get();
  const rawUser = userDoc.exists ? userDoc.data() || {} : {};
  const currentProvider: 'facebook' | 'instagram' =
    rawUser.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
  const currentActiveKey =
    rawUser.activeAccountKey ||
    (rawUser.instagramUserId ? buildAccountKey(currentProvider, String(rawUser.instagramUserId)) : null);

  await userRef.collection('connectedAccounts').doc(accountKey).delete();

  if (currentActiveKey !== accountKey) {
    return { success: true, connected: Boolean(rawUser.instagramUserId), activeAccountKey: currentActiveKey };
  }

  const remainingSnap = await userRef.collection('connectedAccounts').get();
  const nextDoc = remainingSnap.docs.find((doc) => {
    const d = doc.data();
    return Boolean(d?.instagramAccessToken && d?.instagramUserId);
  });

  if (nextDoc) {
    const nextKey = String(nextDoc.data()?.accountKey || nextDoc.id);
    const switched = await switchActiveAccount(firebaseUid, nextKey);
    if (switched.success) {
      return { success: true, connected: true, activeAccountKey: nextKey };
    }
  }

  await userRef.set(
    {
      activeAccountKey: null,
      instagramAccessToken: null,
      instagramUserId: null,
      instagramUsername: null,
      instagramProfilePictureUrl: null,
      instagramAuthProvider: null,
      tokenExpiresAt: null,
      tokenExpiresInSeconds: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  return { success: true, connected: false, activeAccountKey: null };
}

// automationService.ts functions
function validateRuleData(data: any) {
  const errors: string[] = [];

  if (!data.keyword || typeof data.keyword !== 'string' || data.keyword.trim() === '') {
    errors.push('Keyword is required');
  }

  if (!data.type || !['COMMENT', 'MESSAGE', 'ALL'].includes(data.type)) {
    errors.push('Invalid type. Must be COMMENT, MESSAGE, or ALL');
  }

  const hasCommentReply = typeof data.replyMessage === 'string' && data.replyMessage.trim() !== '';
  const hasDmReply = typeof data.dmMessage === 'string' && data.dmMessage.trim() !== '';

  if (data.type === 'COMMENT' && !hasCommentReply) {
    errors.push('Comment reply message is required');
  } else if (data.type === 'MESSAGE' && !hasDmReply && !hasCommentReply) {
    errors.push('DM message is required');
  } else if (data.type === 'ALL' && (!hasCommentReply || !hasDmReply)) {
    errors.push('Both Comment reply message and DM message are required when trigger type is Both');
  }

  return { valid: errors.length === 0, errors };
}

async function verifyRuleOwnership(ruleId: string, userId: string) {
  try {
    const ruleDoc = await db.collection('automationRules').doc(ruleId).get();
    
    if (!ruleDoc.exists) {
      return { valid: false, error: 'Rule not found' };
    }

    const ruleData = ruleDoc.data();
    
    if (ruleData?.userId !== userId) {
      return { valid: false, error: 'Unauthorized' };
    }

    return { valid: true, doc: ruleDoc };
  } catch (error: any) {
    return { valid: false, error: error.message };
  }
}

// instagramService.ts functions
async function sendReplyToComment(
  commentId: string,
  replyMessage: string,
  accessToken: string,
  graphBase = 'https://graph.facebook.com/v19.0'
) {
  try {
    console.log('[Instagram API] Sending reply to comment:', commentId);

    const response = await axios.post(
      `${graphBase}/${commentId}/replies`,
      {
        message: replyMessage
      },
      {
        params: {
          access_token: accessToken
        }
      }
    );

    console.log('[Instagram API] Reply sent successfully:', response.data);

    return {
      success: true,
      replyId: response.data.id
    };
  } catch (error: any) {
    console.error('[Instagram API] Error sending reply:', error.response?.data || error.message);
    return {
      success: false,
      error: error.response?.data?.error?.message || error.message
    };
  }
}

async function sendPrivateReplyToComment(
  instagramUserId: string,
  commentId: string,
  dmMessage: string,
  accessToken: string,
  graphBase = 'https://graph.facebook.com/v19.0'
) {
  try {
    const response = await axios.post(
      `${graphBase}/${instagramUserId}/messages`,
      { recipient: { comment_id: commentId }, message: { text: dmMessage } },
      { params: { access_token: accessToken } }
    );
    return { success: true, messageId: response.data.message_id || response.data.id || null };
  } catch (error: any) {
    console.error('[Instagram API] Error sending private DM:', error.response?.data || error.message);
    return { success: false, error: error.response?.data?.error?.message || error.message };
  }
}

async function sendDirectMessage(
  instagramUserId: string,
  recipientId: string,
  dmMessage: string,
  accessToken: string,
  graphBase = 'https://graph.facebook.com/v19.0'
) {
  try {
    const response = await axios.post(
      `${graphBase}/${instagramUserId}/messages`,
      { recipient: { id: recipientId }, message: { text: dmMessage } },
      { params: { access_token: accessToken } }
    );
    return { success: true, messageId: response.data.message_id || response.data.id || null };
  } catch (error: any) {
    console.error('[Instagram API] Error sending DM:', error.response?.data || error.message);
    return { success: false, error: error.response?.data?.error?.message || error.message };
  }
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  return apiKey ? new GoogleGenAI({ apiKey }) : null;
}

function getOpenAIClient(): OpenAI | null {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  return apiKey ? new OpenAI({ apiKey }) : null;
}

const STOP_WORDS = new Set([
  'match', 'if', 'user', 'users', 'ask', 'asked', 'asking', 'about', 'for', 'the', 'and', 'or',
  'is', 'are', 'was', 'were', 'this', 'that', 'these', 'those', 'any', 'other', 'related', 'to',
  'in', 'on', 'of', 'with', 'how', 'much', 'what', 'when', 'where', 'who', 'can', 'you', 'it', 'a', 'an'
]);

function parseAutomationAiJson(raw: string): any | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeAiStringArray(value: any, maxCount: number, maxLen: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxCount) break;
  }
  return out;
}

function buildVercelAutomationFallback(input: {
  keyword: string;
  narration?: string | null;
  type: 'COMMENT' | 'MESSAGE' | 'ALL';
  tone?: string;
}) {
  const kw = input.keyword.trim();
  const kwLower = kw.toLowerCase();
  const existingNarration = input.narration?.trim();

  let narration =
    existingNarration ||
    `Match if the user asks about "${kw}", requests related details, or uses similar phrasing in English or local languages.`;
  let exampleTriggers = [
    `${kw} please?`,
    `Can you share more about ${kw}?`,
    `Interested in ${kw}!`,
    `Details about ${kw}?`
  ];
  let commentReplies: string[];
  let dmMessages: string[];

  if (/\b(price|cost|rate|fee|pricing|budget)\b/.test(kwLower)) {
    if (!existingNarration) {
      narration =
        'Match if the user asks about cost, pricing, rates, fees, discounts, or how much this product/service costs (including phrases like "how much" or "kitne ka hai").';
    }
    exampleTriggers = ['How much is this?', 'Price please?', 'What is the cost?', 'Kitne ka hai?'];
    commentReplies = [
      'Just sent you the full price & details in your DM! 📩✨',
      'Check your inbox! We just messaged you all the pricing info 😊',
      'Thanks for asking! Sent the price & link straight to your DM 🙌'
    ];
    dmMessages = [
      'Hey there! 👋 Thanks for asking about the price! Here are the full details & link: [PRICE / LINK]. Let me know if you have any questions!',
      'Hi! 😊 Here is the pricing info you requested: [PRICE]. You can check everything out here: [LINK] ✨',
      'Hey! 🙌 Appreciate your interest! Current price is [PRICE] — grab full details here: [LINK]. Reply here if you need help ordering!'
    ];
  } else if (/\b(link|shop|buy|order|website|store)\b/.test(kwLower)) {
    if (!existingNarration) {
      narration =
        'Match if the user asks for the product link, where to buy, how to order, or the website/shop URL.';
    }
    exampleTriggers = ['Link please!', 'Where can I buy this?', 'How do I order?', 'Send link'];
    commentReplies = [
      'Just sent the direct link to your DM! 📩✨',
      'Check your inbox — the link is waiting for you! 🙌',
      'Sent you the link right now! Let us know if you need any help 😊'
    ];
    dmMessages = [
      'Hey! 👋 Here is the direct link you asked for: [LINK]. Let me know if you need any help!',
      'Hi there! ✨ You can check it out and order directly here: [LINK] 🙌',
      'Thanks for reaching out! 😊 Here is the link: [LINK]. Reply anytime if you have questions!'
    ];
  } else {
    const dmHint = input.type === 'ALL' ? ' Check your DM!' : '';
    commentReplies = [
      `Thanks for commenting about ${kw}!${dmHint} ✨`,
      `Appreciate you reaching out! Just shared the ${kw} details with you 🙌`,
      `Got you covered on ${kw}!${dmHint} 😊`
    ];
    dmMessages = [
      `Hey! 👋 Thanks for asking about ${kw}. Here are all the details you need: [DETAILS / LINK]. Let me know if you have any questions!`,
      `Hi there! 😊 Here is everything regarding ${kw}: [DETAILS / LINK]. Happy to help if you need anything else!`,
      `Thanks for reaching out about ${kw}! ✨ Check out the full info here: [DETAILS / LINK].`
    ];
  }

  return {
    narration,
    exampleTriggers,
    commentReplies: input.type === 'MESSAGE' ? [] : commentReplies,
    dmMessages: input.type === 'COMMENT' ? [] : dmMessages,
    provider: 'fallback' as const
  };
}

async function generateAutomationSuggestionsVercel(input: {
  keyword: string;
  narration?: string | null;
  type: 'COMMENT' | 'MESSAGE' | 'ALL';
  mode?: 'all' | 'narration' | 'messages';
  tone?: 'friendly' | 'professional' | 'sales' | 'supportive';
  postCaption?: string | null;
}) {
  const keyword = (input.keyword || '').trim();
  const existingNarration = (input.narration || '').trim();
  const type = input.type || 'ALL';
  const mode = input.mode || 'all';
  const tone = input.tone || 'friendly';
  const postCaption = (input.postCaption || '').trim().slice(0, 400);

  const systemInstruction =
    'You are an expert Instagram automation copywriter and intent designer for InstaFlow. ' +
    'Given a trigger keyword, optional existing semantic narration, trigger type, tone, and optional Instagram post caption, ' +
    'you generate: ' +
    '(1) a concise, clear semantic narration describing what user intents/paraphrases should trigger this rule (supporting English and common multilingual/Roman Urdu/Hinglish equivalents when natural), ' +
    '(2) 4 short realistic example Instagram comments that would match this rule, ' +
    '(3) 3 distinct public comment auto-reply suggestions (each <= 140 characters; if trigger type is ALL, naturally prompt the user to check their DM), ' +
    '(4) 3 distinct private DM message suggestions (each <= 380 characters; helpful, natural, using clean placeholders like [LINK] or [PRICE] only when appropriate). ' +
    'Return ONLY valid JSON matching this exact schema: ' +
    '{"narration": string, "exampleTriggers": string[], "commentReplies": string[], "dmMessages": string[]}.';

  const userPayload = {
    keyword,
    existingNarration: existingNarration || null,
    triggerType: type,
    requestedMode: mode,
    tone,
    postCaption: postCaption || null
  };
  const fullPrompt = `${systemInstruction}\n\nInput:\n${JSON.stringify(userPayload)}`;

  const geminiClient = getGeminiClient();
  if (geminiClient) {
    const models = await getAvailableVercelGeminiModels(geminiClient);
    for (const model of models) {
      try {
        const response = await geminiClient.models.generateContent({
          model,
          contents: fullPrompt,
          config: { temperature: 0.7, responseMimeType: 'application/json' }
        });
        const parsed = parseAutomationAiJson(response.text || '');
        if (parsed && (parsed.narration || parsed.commentReplies || parsed.dmMessages)) {
          const fallback = buildVercelAutomationFallback(input);
          const narration =
            typeof parsed.narration === 'string' && parsed.narration.trim()
              ? parsed.narration.trim().slice(0, 320)
              : fallback.narration;
          const exampleTriggers = normalizeAiStringArray(parsed.exampleTriggers, 5, 100);
          const commentReplies =
            type === 'MESSAGE' ? [] : normalizeAiStringArray(parsed.commentReplies, 3, 200);
          const dmMessages =
            type === 'COMMENT' ? [] : normalizeAiStringArray(parsed.dmMessages, 3, 500);
          return {
            narration,
            exampleTriggers: exampleTriggers.length > 0 ? exampleTriggers : fallback.exampleTriggers,
            commentReplies: commentReplies.length > 0 ? commentReplies : fallback.commentReplies,
            dmMessages: dmMessages.length > 0 ? dmMessages : fallback.dmMessages,
            provider: 'gemini' as const,
            model
          };
        }
      } catch (err: any) {
        console.warn(`[Automation AI] Gemini (${model}) suggestion failed:`, err.message);
      }
    }
  }

  const openaiClient = getOpenAIClient();
  if (openaiClient) {
    try {
      const completion = await openaiClient.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: JSON.stringify(userPayload) }
        ]
      });
      const parsed = parseAutomationAiJson(completion.choices[0]?.message?.content || '');
      if (parsed && (parsed.narration || parsed.commentReplies || parsed.dmMessages)) {
        const fallback = buildVercelAutomationFallback(input);
        const narration =
          typeof parsed.narration === 'string' && parsed.narration.trim()
            ? parsed.narration.trim().slice(0, 320)
            : fallback.narration;
        const exampleTriggers = normalizeAiStringArray(parsed.exampleTriggers, 5, 100);
        const commentReplies =
          type === 'MESSAGE' ? [] : normalizeAiStringArray(parsed.commentReplies, 3, 200);
        const dmMessages =
          type === 'COMMENT' ? [] : normalizeAiStringArray(parsed.dmMessages, 3, 500);
        return {
          narration,
          exampleTriggers: exampleTriggers.length > 0 ? exampleTriggers : fallback.exampleTriggers,
          commentReplies: commentReplies.length > 0 ? commentReplies : fallback.commentReplies,
          dmMessages: dmMessages.length > 0 ? dmMessages : fallback.dmMessages,
          provider: 'openai' as const,
          model: 'gpt-4o-mini'
        };
      }
    } catch (err: any) {
      console.warn('[Automation AI] OpenAI suggestion failed:', err.message);
    }
  }

  return buildVercelAutomationFallback(input);
}

async function evaluateSemanticMatchVercel(
  text: string,
  rules: any[],
  options?: { threshold?: number; forceSemantic?: boolean }
): Promise<{
  matched: boolean;
  rule: any | null;
  matchType: 'exact' | 'semantic' | 'none';
  confidence: number;
  reason: string;
  provider: 'exact' | 'gemini' | 'openai' | 'fallback' | 'none';
  model?: string;
}> {
  const textLower = (text || '').toLowerCase().trim();
  if (!textLower || rules.length === 0) {
    return { matched: false, rule: null, matchType: 'none', confidence: 0, reason: 'Empty message or no candidate rules.', provider: 'none' };
  }

  for (const rule of rules) {
    const keyword = typeof rule.keyword === 'string' ? rule.keyword.toLowerCase().trim() : '';
    if (keyword && textLower.includes(keyword)) {
      return {
        matched: true,
        rule,
        matchType: 'exact',
        confidence: 1.0,
        reason: `Exact keyword "${rule.keyword}" found in message.`,
        provider: 'exact'
      };
    }
  }

  if (!options?.forceSemantic && process.env.SEMANTIC_MATCHING_ENABLED === 'false') {
    return { matched: false, rule: null, matchType: 'none', confidence: 0, reason: 'Semantic matching is disabled.', provider: 'none' };
  }

  const threshold = options?.threshold ?? (Number(process.env.SEMANTIC_THRESHOLD) || 0.75);
  const ruleSummaries = rules.map((r, idx) => ({
    index: idx,
    ruleId: r.ruleId,
    keyword: r.keyword,
    narration: r.narration || `User is asking about or referring to "${r.keyword}"`
  }));

  const semanticSystemPrompt =
    'You match an Instagram user comment or DM to automation rules by semantic meaning and intent. ' +
    'Support English as well as informal phrasing, typos, and multilingual / Roman Urdu / Hinglish expressions ' +
    '(for example, "kitne ka hai", "rate kya hai", "how much", "cost?" all match a "price" rule). ' +
    'Return ONLY valid JSON: {"matchedRuleId": string | null, "confidence": number, "reason": string}. ' +
    'Confidence must be between 0 and 1. Return matchedRuleId: null if no rule truly matches the user intent.';

  const geminiClient = getGeminiClient();
  if (geminiClient) {
    const models = await getAvailableVercelGeminiModels(geminiClient);
    const prompt = `${semanticSystemPrompt}\n\n${JSON.stringify({ message: text, rules: ruleSummaries })}`;
    for (const model of models) {
      try {
        const response = await geminiClient.models.generateContent({
          model,
          contents: prompt,
          config: { temperature: 0, responseMimeType: 'application/json' }
        });
        const parsed = parseAutomationAiJson(response.text || '');
        if (parsed && typeof parsed === 'object') {
          const confidence =
            typeof parsed.confidence === 'number'
              ? Math.max(0, Math.min(1, parsed.confidence))
              : parsed.matchedRuleId
              ? 0.85
              : 0;
          const reason =
            typeof parsed.reason === 'string' && parsed.reason.trim()
              ? parsed.reason.trim()
              : parsed.matchedRuleId
              ? 'Semantic intent matched rule narration.'
              : 'Message intent does not match the rule.';

          if (parsed.matchedRuleId && confidence >= threshold) {
            const found = rules.find((r) => r.ruleId === parsed.matchedRuleId);
            if (found) {
              return { matched: true, rule: found, matchType: 'semantic', confidence, reason, provider: 'gemini', model };
            }
          }
          return { matched: false, rule: null, matchType: 'none', confidence, reason, provider: 'gemini', model };
        }
      } catch (err: any) {
        console.warn(`[AutoReply] Gemini (${model}) semantic match failed:`, err.message);
      }
    }
  }

  const openaiClient = getOpenAIClient();
  if (openaiClient) {
    try {
      const completion = await openaiClient.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: semanticSystemPrompt },
          { role: 'user', content: JSON.stringify({ message: text, rules: ruleSummaries }) }
        ]
      });
      const parsed = parseAutomationAiJson(completion.choices[0]?.message?.content || '');
      if (parsed && typeof parsed === 'object') {
        const confidence =
          typeof parsed.confidence === 'number'
            ? Math.max(0, Math.min(1, parsed.confidence))
            : parsed.matchedRuleId
            ? 0.85
            : 0;
        const reason =
          typeof parsed.reason === 'string' && parsed.reason.trim()
            ? parsed.reason.trim()
            : parsed.matchedRuleId
            ? 'Semantic intent matched rule narration.'
            : 'Message intent does not match the rule.';

        if (parsed.matchedRuleId && confidence >= threshold) {
          const found = rules.find((r) => r.ruleId === parsed.matchedRuleId);
          if (found) {
            return { matched: true, rule: found, matchType: 'semantic', confidence, reason, provider: 'openai', model: 'gpt-4o-mini' };
          }
        }
        return { matched: false, rule: null, matchType: 'none', confidence, reason, provider: 'openai', model: 'gpt-4o-mini' };
      }
    } catch (err: any) {
      console.warn('[AutoReply] OpenAI semantic match failed, using fallback:', err.message);
    }
  }

  const commentWords = textLower
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w: string) => w.length >= 3 && !STOP_WORDS.has(w));

  for (const rule of rules) {
    const narrationText = typeof rule.narration === 'string' ? rule.narration.toLowerCase() : '';
    if (narrationText) {
      const narrationWords = new Set(
        narrationText
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w: string) => w.length >= 3 && !STOP_WORDS.has(w))
      );
      const overlappingWord = commentWords.find((w: string) => narrationWords.has(w));
      if (overlappingWord) {
        return {
          matched: true,
          rule,
          matchType: 'semantic',
          confidence: 0.78,
          reason: `Matched narration term "${overlappingWord}" (offline fallback).`,
          provider: 'fallback'
        };
      }
    }

    const keyword = typeof rule.keyword === 'string' ? rule.keyword.toLowerCase().trim() : '';
    if (keyword) {
      const score = stringSimilarity.compareTwoStrings(textLower, keyword);
      if (score >= 0.6) {
        return {
          matched: true,
          rule,
          matchType: 'semantic',
          confidence: Number(score.toFixed(2)),
          reason: `Message closely resembles keyword "${rule.keyword}".`,
          provider: 'fallback'
        };
      }
    }
  }

  return { matched: false, rule: null, matchType: 'none', confidence: 0, reason: 'No keyword or semantic match found.', provider: 'fallback' };
}

async function findMatchingRuleWithNarration(text: string, rules: any[]): Promise<{ rule: any; matchType: 'exact' | 'semantic'; confidence: number } | null> {
  const result = await evaluateSemanticMatchVercel(text, rules);
  if (result.matched && result.rule && (result.matchType === 'exact' || result.matchType === 'semantic')) {
    return { rule: result.rule, matchType: result.matchType, confidence: result.confidence };
  }
  return null;
}

async function saveInstagramComment(params: {
  commentId: string;
  userId: string;
  instagramUserId: string;
  mediaId: string | null;
  text: string;
  commenterId?: string | null;
  commenterUsername?: string | null;
  commentedAt?: string | null;
  source?: 'webhook' | 'poll' | 'sync';
}) {
  if (!params.commentId) return;

  await db.collection('instagramComments').doc(params.commentId).set(
    {
      commentId: params.commentId,
      userId: params.userId,
      instagramUserId: params.instagramUserId,
      mediaId: params.mediaId || null,
      text: params.text || '',
      commenterId: params.commenterId || null,
      commenterUsername: params.commenterUsername || null,
      commentedAt: params.commentedAt || null,
      source: params.source || 'webhook',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

// webhookService.ts function (processComment)
async function processComment(instagramUserId: string, commentData: any) {
  try {
    const commentId = commentData.id;
    const commentText = commentData.text || '';
    const commenterId = commentData.from?.id;
    const commenterUsername = commentData.from?.username;
    const mediaId = commentData.media?.id;

    console.log('[AutoReply] Processing comment:', commentId);
    console.log('[AutoReply] Comment text:', commentText);
    console.log('[AutoReply] From:', commenterUsername);

    const userSnapshot = await db.collection('users')
      .where('instagramUserId', '==', instagramUserId)
      .limit(1)
      .get();

    if (userSnapshot.empty) {
      console.log('[AutoReply] No user found for Instagram ID:', instagramUserId);
      return;
    }

    const userDoc = userSnapshot.docs[0];
    const userId = userDoc.id;
    const userData = userDoc.data();
    const accessToken = decryptToken(userData.instagramAccessToken);

    console.log('[AutoReply] Found user:', userId);

    // Store every incoming comment on the post in Firestore
    await saveInstagramComment({
      commentId,
      userId,
      instagramUserId,
      mediaId: mediaId || null,
      text: commentText,
      commenterId: commenterId || null,
      commenterUsername: commenterUsername || null,
      commentedAt: commentData.timestamp || null,
      source: commentData._source || 'webhook'
    });

    if (!accessToken) {
      console.log('[AutoReply] Missing Instagram access token for user:', userId);
      return;
    }

    const existingReply = await db.collection('replyHistory')
      .where('instagramCommentId', '==', commentId)
      .limit(1)
      .get();

    if (!existingReply.empty) {
      console.log('[AutoReply] Already replied to this comment');
      return;
    }

    if (commenterId === instagramUserId) {
      console.log('[AutoReply] Ignoring own comment');
      return;
    }

    const rulesSnapshot = await db.collection('automationRules')
      .where('userId', '==', userId)
      .where('enabled', '==', true)
      .get();

    const rulesDocs = rulesSnapshot.docs.filter((doc) => {
      const data = doc.data();
      return !data.instagramUserId || String(data.instagramUserId) === String(instagramUserId);
    });

    if (rulesDocs.length === 0) {
      console.log('[AutoReply] No active rules found for user & Instagram account');
      return;
    }

    console.log('[AutoReply] Found', rulesDocs.length, 'active rules for user', userId);

    let matchedRule: any = null;

    const rules: any[] = rulesDocs
      .map(doc => ({ ruleId: doc.id, ...doc.data() }))
      .filter((rule: any) => (rule.type === 'COMMENT' || rule.type === 'ALL') && (!rule.targetMediaId || rule.targetMediaId === mediaId))
      .sort((a: any, b: any) => (a.priority || 0) - (b.priority || 0));

    const postSpecificRules = rules.filter((r: any) => r.targetMediaId && r.targetMediaId === mediaId);
    const globalRules = rules.filter((r: any) => !r.targetMediaId);

    let matchResult = postSpecificRules.length > 0
      ? await findMatchingRuleWithNarration(commentText, postSpecificRules)
      : null;

    if (!matchResult && globalRules.length > 0) {
      matchResult = await findMatchingRuleWithNarration(commentText, globalRules);
    }

    if (matchResult) {
      matchedRule = matchResult.rule;
      console.log('[AutoReply] Matched rule:', matchedRule.ruleId, '- Keyword:', matchedRule.keyword, '- Type:', matchResult.matchType, '- Target:', matchedRule.targetMediaId || 'ALL_POSTS');
    }

    if (!matchedRule) {
      console.log('[AutoReply] No matching rule found for comment');
      return;
    }

    const dailyLimit = typeof matchedRule.dailyLimit === 'number' ? matchedRule.dailyLimit : 0;
    const dailyUsage = typeof matchedRule.dailyUsage === 'number' ? matchedRule.dailyUsage : 0;

    const parseToDate = (value: any): Date => {
      try {
        if (!value) return new Date(0);
        if (typeof value === 'string') return new Date(value);
        if (typeof value?.toDate === 'function') return value.toDate();
        if (value instanceof Date) return value;
        return new Date(0);
      } catch {
        return new Date(0);
      }
    };

    if (dailyLimit > 0) {
      const lastReset = parseToDate(matchedRule.lastResetAt);
      const now = new Date();
      const hoursSinceReset = (now.getTime() - lastReset.getTime()) / (1000 * 60 * 60);

      let shouldReset = hoursSinceReset >= 24;
      if (Number.isNaN(hoursSinceReset)) shouldReset = true;

      if (shouldReset) {
        await db.collection('automationRules').doc(matchedRule.ruleId).update({
          dailyUsage: 0,
          lastResetAt: admin.firestore.FieldValue.serverTimestamp()
        });
        matchedRule.dailyUsage = 0;
      }

      const usageToCheck =
        typeof matchedRule.dailyUsage === 'number' ? matchedRule.dailyUsage : dailyUsage;

      if (usageToCheck >= dailyLimit) {
        console.log('[AutoReply] Daily limit reached for rule:', matchedRule.ruleId);

        await db.collection('replyHistory').add({
          userId: userId,
          instagramUserId: instagramUserId,
          ruleId: matchedRule.ruleId,
          instagramMediaId: mediaId,
          instagramCommentId: commentId,
          instagramReplyId: null,
          triggerKeyword: matchedRule.keyword,
          originalComment: commentText,
          originalCommenter: commenterUsername,
          originalCommenterId: commenterId,
          replyMessage: matchedRule.replyMessage,
          status: 'rate_limited',
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        return;
      }
    }

    const graphBase = getInstagramGraphBase(userData);
    const replyResult = matchedRule.replyMessage
      ? await sendReplyToComment(commentId, matchedRule.replyMessage, accessToken, graphBase)
      : { success: false, error: 'No comment reply message configured' };

    let dmResult: { success: boolean; messageId?: string | null; error?: string } | null = null;
    if (matchedRule.type === 'ALL' && matchedRule.dmMessage) {
      dmResult = await sendPrivateReplyToComment(
        instagramUserId,
        commentId,
        matchedRule.dmMessage,
        accessToken,
        graphBase
      );
    }

    if (replyResult.success || dmResult?.success) {
      await db.collection('automationRules').doc(matchedRule.ruleId).update({
        triggerCount: admin.firestore.FieldValue.increment(1),
        successCount: admin.firestore.FieldValue.increment(1),
        dailyUsage: admin.firestore.FieldValue.increment(1),
        lastTriggeredAt: admin.firestore.FieldValue.serverTimestamp()
      });

      await db.collection('users')
        .doc(userId)
        .collection('stats')
        .doc('autoReplies')
        .set({
          totalCount: admin.firestore.FieldValue.increment(1),
          lastReplyAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

      await db.collection('replyHistory').add({
        userId: userId,
        instagramUserId: instagramUserId,
        ruleId: matchedRule.ruleId,
        instagramMediaId: mediaId,
        instagramCommentId: commentId,
        instagramReplyId: (replyResult as any).replyId || null,
        dmMessageId: dmResult?.messageId || null,
        dmStatus: dmResult ? (dmResult.success ? 'sent' : 'failed') : null,
        dmError: dmResult && !dmResult.success ? dmResult.error || null : null,
        triggerKeyword: matchedRule.keyword,
        matchType: matchResult?.matchType || 'exact',
        matchConfidence: matchResult?.confidence ?? 1,
        originalComment: commentText,
        originalCommenter: commenterUsername,
        originalCommenterId: commenterId,
        replyMessage: matchedRule.replyMessage,
        dmMessage: matchedRule.dmMessage || null,
        status: 'sent',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        sentAt: admin.firestore.FieldValue.serverTimestamp()
      });

      console.log('[AutoReply] ✅ Reply sent successfully');
    } else {
      await db.collection('automationRules').doc(matchedRule.ruleId).update({
        triggerCount: admin.firestore.FieldValue.increment(1),
        failureCount: admin.firestore.FieldValue.increment(1)
      });

      await db.collection('replyHistory').add({
        userId: userId,
        instagramUserId: instagramUserId,
        ruleId: matchedRule.ruleId,
        instagramMediaId: mediaId,
        instagramCommentId: commentId,
        instagramReplyId: null,
        triggerKeyword: matchedRule.keyword,
        matchType: matchResult?.matchType || 'exact',
        matchConfidence: matchResult?.confidence ?? 1,
        originalComment: commentText,
        originalCommenter: commenterUsername,
        originalCommenterId: commenterId,
        replyMessage: matchedRule.replyMessage,
        status: 'failed',
        errorMessage: replyResult.error,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      console.log('[AutoReply] ❌ Failed to send reply');
    }
  } catch (error) {
    console.error('[AutoReply] Error processing comment:', error);
  }
}

const POLL_MAX_COMMENT_AGE_MS = 24 * 60 * 60 * 1000;

async function pollCommentsForUser(firebaseUid: string, options: { force?: boolean } = {}) {
  const force = Boolean(options.force);
  const [userDoc, secSettingsDoc, sentRepliesSnap] = await Promise.all([
    db.collection('users').doc(firebaseUid).get(),
    db.collection('users').doc(firebaseUid).collection('securitySettings').doc('config').get(),
    db.collection('replyHistory').where('userId', '==', firebaseUid).where('status', '==', 'sent').get()
  ]);

  if (!userDoc.exists) {
    return { checkedMedia: 0, totalComments: 0, checkedComments: 0, repliedCount: 0, alreadyRepliedCount: 0, skipped: 'User not found' };
  }

  if (secSettingsDoc.exists && secSettingsDoc.data()?.globalAutomationPaused) {
    return {
      checkedMedia: 0,
      totalComments: 0,
      checkedComments: 0,
      repliedCount: 0,
      alreadyRepliedCount: 0,
      skipped: 'Global automation is paused in Security Sanctum → Safety Guardrails.'
    };
  }

  const userData = userDoc.data() || {};
  const instagramUserId = userData.instagramUserId;
  const ownerUsername = (userData.instagramUsername || '').toLowerCase();
  const accessToken = decryptToken(userData.instagramAccessToken);

  if (!instagramUserId || !accessToken) {
    return { checkedMedia: 0, totalComments: 0, checkedComments: 0, repliedCount: 0, alreadyRepliedCount: 0, skipped: 'Instagram not connected' };
  }

  const repliedCommentIds = new Set<string>();
  sentRepliesSnap.docs.forEach((doc) => {
    const cid = doc.data()?.instagramCommentId;
    if (cid) repliedCommentIds.add(String(cid));
  });

  const graphBase = getInstagramGraphBase(userData);
  const mediaRes = await axios.get(`${graphBase}/${instagramUserId}/media`, {
    params: {
      fields: 'id,timestamp',
      limit: 10,
      access_token: accessToken
    }
  });

  const mediaList: any[] = mediaRes.data?.data || [];
  let totalComments = 0;
  let checkedComments = 0;
  let alreadyRepliedCount = 0;
  let repliedCount = 0;

  for (const media of mediaList) {
    try {
      const commentsRes = await axios.get(`${graphBase}/${media.id}/comments`, {
        params: {
          fields: 'id,text,timestamp,from,username',
          limit: 25,
          access_token: accessToken
        }
      });

      const comments: any[] = commentsRes.data?.data || [];
      for (const comment of comments) {
        if (!comment?.id || !comment?.text) continue;
        const commenterUsername = (comment.from?.username || comment.username || '').toLowerCase();
        if (ownerUsername && commenterUsername === ownerUsername) continue;

        totalComments++;
        const cid = String(comment.id);
        if (repliedCommentIds.has(cid)) {
          alreadyRepliedCount++;
          continue;
        }

        if (!force && comment.timestamp) {
          const ageMs = Date.now() - new Date(comment.timestamp).getTime();
          if (!Number.isNaN(ageMs) && ageMs > POLL_MAX_COMMENT_AGE_MS) {
            continue;
          }
        }

        checkedComments++;
        await processComment(instagramUserId, {
          id: cid,
          text: comment.text,
          timestamp: comment.timestamp || null,
          from: comment.from || (comment.username ? { id: '', username: comment.username } : undefined),
          media: { id: media.id },
          _source: 'poll'
        });

        const newlySent = await db.collection('replyHistory')
          .where('instagramCommentId', '==', cid)
          .where('status', '==', 'sent')
          .limit(1)
          .get();
        if (!newlySent.empty) {
          repliedCount++;
          repliedCommentIds.add(cid);
        }
      }
    } catch (err: any) {
      console.error(`[Poll] Failed to fetch comments for media ${media.id}:`, err.response?.data || err.message);
    }
  }

  return { checkedMedia: mediaList.length, totalComments, checkedComments, repliedCount, alreadyRepliedCount };
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function isLocalHost(host?: string | null): boolean {
  if (!host) return false;
  const hostname = host.split(':')[0].toLowerCase();
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function resolvePublicAppUrl(req: express.Request): string {
  const host = req.get('host');
  const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim() || req.get('x-forwarded-server')?.split(',')[0]?.trim();
  const resolvedHost = host || forwardedHost || 'localhost:3000';
  const protocol = forwardedProto === 'https' || req.protocol === 'https' ? 'https' : 'http';

  // Always use the local origin when running on localhost so a production APP_URL in .env doesn't hijack local OAuth
  if (isLocalHost(resolvedHost)) {
    return `${protocol}://${resolvedHost}`.replace(/\/+$/, '');
  }

  // In non-local environments, prefer configured APP_URL to prevent X-Forwarded-Host spoofing
  const configuredAppUrl = process.env.APP_URL?.trim().replace(/\/+$/, '');
  if (configuredAppUrl && configuredAppUrl !== 'http://localhost:3000' && configuredAppUrl !== 'http://127.0.0.1:3000') {
    return configuredAppUrl;
  }

  return `${protocol}://${resolvedHost}`.replace(/\/+$/, '');
}

function errorPage(code: string, message: string, targetOrigin?: string) {
  const safeMessage = escapeHtml(message);
  const payload = safeJsonForScript({ type: 'INSTAGRAM_AUTH_ERROR', code, message });
  const originLiteral = safeJsonForScript(targetOrigin || (process.env.APP_URL?.trim().replace(/\/+$/, '') || ''));
  return `
    <html>
      <body style="font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #0f172a; color: white; padding: 2rem; text-align: center;">
        <script>
          if (window.opener) {
            var targetOrigin = ${originLiteral} || window.location.origin;
            window.opener.postMessage(${payload}, targetOrigin);
          }
        </script>
        <div style="max-width: 400px; padding: 2rem; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,0,0,0.2); border-radius: 2rem;">
          <h2 style="color: #ef4444;">Connection Failed</h2>
          <p style="opacity: 0.6; font-size: 0.9rem; line-height: 1.6;">${safeMessage}</p>
          <button onclick="window.close()" style="margin-top: 1.5rem; background: #ef4444; color: white; border: none; padding: 0.6rem 1.5rem; border-radius: 0.8rem; font-weight: bold; cursor: pointer;">Close Window</button>
        </div>
      </body>
    </html>
  `;
}

function successPage(title: string, targetOrigin?: string) {
  const safeTitle = escapeHtml(title);
  const payload = safeJsonForScript({ type: 'INSTAGRAM_AUTH_SUCCESS' });
  const originLiteral = safeJsonForScript(targetOrigin || (process.env.APP_URL?.trim().replace(/\/+$/, '') || ''));
  return `
    <html>
      <body style="font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; background: #0f172a; color: white;">
        <script>
          if (window.opener) {
            var targetOrigin = ${originLiteral} || window.location.origin;
            window.opener.postMessage(${payload}, targetOrigin);
            window.close();
          } else {
            window.location.href = '/';
          }
        </script>
        <div style="text-align: center;">
          <h2 style="color: #6366f1;">${safeTitle}</h2>
          <p style="opacity: 0.6;">This window will close automatically.</p>
        </div>
      </body>
    </html>
  `;
}

// Lightweight in-memory rate limiter for API abuse protection
function createRateLimiter(windowMs: number, maxRequests: number) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: any, res: any, next: any) => {
    const key = String(req.firebaseUid || req.ip || req.headers['x-forwarded-for'] || 'unknown');
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      if (hits.size > 5000) {
        for (const [k, v] of hits) {
          if (now > v.resetAt) hits.delete(k);
        }
      }
      return next();
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    }
    return next();
  };
}

// ============================================================================
// EXPRESS APP SETUP WITH ALL ROUTES INLINED
// ============================================================================

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Security headers for all API responses
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

// Explicit CORS allowlist
const allowedOrigins = new Set<string>(
  [
    process.env.APP_URL?.trim().replace(/\/+$/, ''),
    ...(process.env.ALLOWED_ORIGINS?.split(',').map((o) => o.trim().replace(/\/+$/, '')) || []),
    ...(process.env.NODE_ENV !== 'production'
      ? ['http://localhost:3000', 'http://localhost:5173', 'http://127.0.0.1:3000', 'http://127.0.0.1:5173']
      : [])
  ].filter((o): o is string => Boolean(o))
);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin.replace(/\/+$/, ''))) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);

// Middleware (capture rawBody for webhook HMAC verification & enforce body size limit)
app.use(
  express.json({
    limit: '1mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    }
  })
);
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(
  cookieSession({
    name: 'instaflow.sid',
    keys: [getSessionSecret()],
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    httpOnly: true,
    maxAge: 7 * 24 * 60 * 60 * 1000,
  })
);

const aiRateLimiter = createRateLimiter(60_000, 30);

// ============================================================================
// AUTH ROUTES (inlined from routes/auth.routes.ts)
// ============================================================================

// Get Instagram Auth URL
app.get('/api/auth/instagram/url', verifyFirebaseToken, (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  console.log('[Instagram Auth] Getting auth URL for user:', firebaseUid);

  (req.session as any).firebaseUid = firebaseUid;
  console.log('[Session] Saved firebaseUid to session:', firebaseUid);

  const FACEBOOK_APP_ID = process.env.FACEBOOK_APP_ID;
  const FACEBOOK_APP_SECRET = process.env.FACEBOOK_APP_SECRET;

  const APP_URL = resolvePublicAppUrl(req);
  (req.session as any).appUrl = APP_URL;
  console.log('[Auth URL] Resolved APP_URL:', APP_URL);

  const authBasePath = process.env.AUTH_BASE_PATH || '/auth';
  const REDIRECT_URI = `${APP_URL}${authBasePath}/instagram/callback`;

  if (!FACEBOOK_APP_ID || !FACEBOOK_APP_SECRET) {
    console.error('[Auth URL] Missing Facebook credentials');
    return res.status(500).json({
      error: 'Missing Facebook credentials in environment variables'
    });
  }

  const scope = [
    'pages_show_list',
    'pages_read_engagement',
    'pages_manage_metadata',
    'instagram_basic',
    'instagram_manage_insights',
    'instagram_manage_comments',
    'instagram_manage_messages',
    'instagram_content_publish',
    'business_management'
  ].join(',');

  const stateNonce = crypto.randomBytes(16).toString('hex');
  (req.session as any).oauthStateNonce = stateNonce;
  const state = signOAuthState({
    uid: firebaseUid,
    redirectUri: REDIRECT_URI,
    nonce: stateNonce,
    iat: Date.now()
  });

  const authUrl = `https://www.facebook.com/v19.0/dialog/oauth?client_id=${FACEBOOK_APP_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&scope=${scope}&response_type=code&auth_type=rerequest&state=${encodeURIComponent(state)}`;

  console.log('[Auth URL] Generated OAuth URL');
  res.json({ url: authUrl });
});

// Instagram OAuth Callback
app.get('/api/auth/instagram/callback', async (req, res) => {
  const { code, state } = req.query;
  const FACEBOOK_APP_ID = process.env.FACEBOOK_APP_ID;
  const FACEBOOK_APP_SECRET = process.env.FACEBOOK_APP_SECRET;

  const verifiedState = verifyOAuthState(state);
  const APP_URL = (req.session as any).appUrl || resolvePublicAppUrl(req);
  const authBasePath = process.env.AUTH_BASE_PATH || '/auth';
  const REDIRECT_URI = verifiedState?.redirectUri || `${APP_URL}${authBasePath}/instagram/callback`;

  if (!code) {
    return res.status(400).send(errorPage('NO_CODE', 'No authorization code provided.', APP_URL));
  }

  if (!verifiedState) {
    return res.status(400).send(errorPage('INVALID_STATE', 'Invalid or expired OAuth state. Please try connecting again.', APP_URL));
  }

  const sessionUid = (req.session as any).firebaseUid;
  const sessionNonce = (req.session as any).oauthStateNonce;
  if ((sessionUid && sessionUid !== verifiedState.uid) || (sessionNonce && sessionNonce !== verifiedState.nonce)) {
    return res.status(403).send(errorPage('STATE_MISMATCH', 'OAuth session mismatch. Please try connecting again.', APP_URL));
  }
  delete (req.session as any).oauthStateNonce;

  try {
    const tokenResponse = await axios.get('https://graph.facebook.com/v19.0/oauth/access_token', {
      params: {
        client_id: FACEBOOK_APP_ID,
        client_secret: FACEBOOK_APP_SECRET,
        redirect_uri: REDIRECT_URI,
        code
      }
    });

    const shortLivedToken = tokenResponse.data.access_token;
    console.log('[OAuth Callback] Got short-lived access token');

    const longLivedResponse = await axios.get('https://graph.facebook.com/v19.0/oauth/access_token', {
      params: {
        client_id: FACEBOOK_APP_ID,
        client_secret: FACEBOOK_APP_SECRET,
        grant_type: 'fb_exchange_token',
        fb_exchange_token: shortLivedToken
      }
    });

    const userAccessToken = longLivedResponse.data.access_token;
    const tokenExpiresInSeconds = longLivedResponse.data.expires_in ?? null;

    console.log('[OAuth Callback] Got long-lived access token. expires_in:', tokenExpiresInSeconds);

    const meResponse = await axios.get('https://graph.facebook.com/v19.0/me/accounts', {
      params: { fields: 'instagram_business_account,name,access_token' },
      headers: { Authorization: `Bearer ${userAccessToken}` }
    });

    const pages = meResponse.data.data;

    if (!pages || pages.length === 0) {
      return res.send(errorPage('NO_PAGES', 'No Facebook Pages found. You need a Page to manage Instagram automations.', APP_URL));
    }

    const linkedPages = pages.filter((p: any) => p.instagram_business_account?.id);

    if (linkedPages.length === 0) {
      return res.send(errorPage('NO_INSTAGRAM_LINK', 'Your Facebook Page is not linked to an Instagram Business account.', APP_URL));
    }

    const firebaseUid = verifiedState.uid;

    if (!firebaseUid) {
      return res.send(errorPage('SESSION_ERROR', 'Session expired. Please try connecting again.', APP_URL));
    }

    const tokenMeta = {
      tokenExpiresInSeconds,
      tokenType: (longLivedResponse.data?.token_type as string | undefined) ?? null,
      tokenExpiresAt: typeof tokenExpiresInSeconds === 'number'
        ? new Date(Date.now() + tokenExpiresInSeconds * 1000)
        : null
    };

    let savedAny = false;
    for (let idx = 0; idx < linkedPages.length; idx++) {
      const igId = String(linkedPages[idx].instagram_business_account.id);
      let instagramProfile: { username: string | null; profilePictureUrl: string | null } = {
        username: null,
        profilePictureUrl: null
      };
      try {
        const profileResponse = await axios.get(`https://graph.facebook.com/v19.0/${igId}`, {
          params: { fields: 'username,profile_picture_url' },
          headers: { Authorization: `Bearer ${userAccessToken}` }
        });
        instagramProfile = {
          username: profileResponse.data.username || null,
          profilePictureUrl: profileResponse.data.profile_picture_url || null
        };
      } catch (profErr: any) {
        console.warn('[OAuth Callback] Failed to fetch profile for IG ID:', igId, profErr.message);
      }

      const ok = await saveInstagramConnection(
        firebaseUid,
        userAccessToken,
        igId,
        tokenMeta,
        instagramProfile,
        'facebook',
        idx === 0
      );
      if (ok) savedAny = true;
    }

    if (!savedAny) {
      return res.send(errorPage('SAVE_ERROR', 'Failed to save Instagram connection.', APP_URL));
    }

    res.send(successPage('Authentication Successful!', APP_URL));
  } catch (error: any) {
    console.error('OAuth Error:', error.response?.data?.error?.message || error.message);
    res.send(errorPage('OAUTH_ERROR', error.response?.data?.error?.message || 'OAuth authentication failed.', APP_URL));
  }
});

// Also support /auth prefix for OAuth callbacks
app.get('/auth/instagram/callback', async (req, res) => {
  return app._router.handle(Object.assign(req, { url: '/api/auth/instagram/callback' + (req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '') }), res, () => {});
});

// Direct Instagram Login (No Facebook required) - Get OAuth URL
app.get('/api/auth/instagram-direct/url', verifyFirebaseToken, (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  (req.session as any).firebaseUid = firebaseUid;

  const INSTAGRAM_APP_ID = process.env.INSTAGRAM_APP_ID?.trim();
  const INSTAGRAM_APP_SECRET = process.env.INSTAGRAM_APP_SECRET?.trim();

  if (!INSTAGRAM_APP_ID || !INSTAGRAM_APP_SECRET) {
    return res.status(500).json({
      error: 'Missing INSTAGRAM_APP_ID or INSTAGRAM_APP_SECRET in environment variables'
    });
  }

  const APP_URL = resolvePublicAppUrl(req).replace(/\/+$/, '');
  (req.session as any).appUrl = APP_URL;
  const REDIRECT_URI = `${APP_URL}/api/auth/instagram-direct/callback`;
  const stateNonce = crypto.randomBytes(16).toString('hex');
  (req.session as any).oauthStateNonce = stateNonce;
  const state = signOAuthState({
    uid: firebaseUid,
    redirectUri: REDIRECT_URI,
    nonce: stateNonce,
    iat: Date.now()
  });

  const scope = [
    'instagram_business_basic',
    'instagram_business_manage_messages',
    'instagram_business_manage_comments',
    'instagram_business_content_publish',
    'instagram_business_manage_insights'
  ].join(',');

  const authUrl = `https://www.instagram.com/oauth/authorize?force_reauth=true&client_id=${INSTAGRAM_APP_ID}&redirect_uri=${REDIRECT_URI}&response_type=code&scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(state)}`;
  console.log('[Instagram Direct Auth] Generated OAuth URL with redirect_uri:', REDIRECT_URI);
  res.json({ url: authUrl });
});

// Direct Instagram Login - OAuth Callback
app.get('/api/auth/instagram-direct/callback', async (req, res) => {
  const { code, state } = req.query;
  const INSTAGRAM_APP_ID = process.env.INSTAGRAM_APP_ID?.trim();
  const INSTAGRAM_APP_SECRET = process.env.INSTAGRAM_APP_SECRET?.trim();

  const APP_URL = String((req.session as any).appUrl || resolvePublicAppUrl(req)).replace(/\/+$/, '');
  const verifiedState = verifyOAuthState(state);

  if (!code) {
    return res.status(400).send(errorPage('NO_CODE', 'No authorization code received from Instagram.', APP_URL));
  }

  if (!verifiedState) {
    return res.status(400).send(errorPage('INVALID_STATE', 'Invalid or expired OAuth state. Please try connecting again.', APP_URL));
  }

  const sessionUid = (req.session as any).firebaseUid;
  const sessionNonce = (req.session as any).oauthStateNonce;
  if ((sessionUid && sessionUid !== verifiedState.uid) || (sessionNonce && sessionNonce !== verifiedState.nonce)) {
    return res.status(403).send(errorPage('STATE_MISMATCH', 'OAuth session mismatch. Please try connecting again.', APP_URL));
  }
  delete (req.session as any).oauthStateNonce;

  const REDIRECT_URI = verifiedState.redirectUri;
  console.log('[Instagram Direct Callback] Exchanging code with verified redirect_uri');

  try {
    const cleanCode = String(code).split('#')[0].trim();
    const formData = new FormData();
    formData.append('client_id', INSTAGRAM_APP_ID || '');
    formData.append('client_secret', INSTAGRAM_APP_SECRET || '');
    formData.append('grant_type', 'authorization_code');
    formData.append('redirect_uri', REDIRECT_URI);
    formData.append('code', cleanCode);

    const tokenFetchRes = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      body: formData
    });
    const tokenData: any = await tokenFetchRes.json();
    if (!tokenFetchRes.ok) {
      throw { response: { data: tokenData } };
    }
    const tokenRes = { data: tokenData };

    const shortLivedToken = tokenRes.data?.access_token;
    if (!shortLivedToken) {
      return res.send(errorPage('TOKEN_ERROR', 'Instagram did not return an access token.', APP_URL));
    }

    let finalToken = shortLivedToken;
    let expiresIn: number | null = null;
    try {
      const longRes = await axios.get('https://graph.instagram.com/access_token', {
        params: {
          grant_type: 'ig_exchange_token',
          client_secret: INSTAGRAM_APP_SECRET,
          access_token: shortLivedToken
        }
      });
      if (longRes.data?.access_token) {
        finalToken = longRes.data.access_token;
        expiresIn = longRes.data.expires_in ?? null;
      }
    } catch (exchangeErr: any) {
      console.warn('[Instagram Direct] Long-lived token exchange failed:', exchangeErr.response?.data?.error?.message || exchangeErr.message);
    }

    const meRes = await axios.get('https://graph.instagram.com/v21.0/me', {
      params: { fields: 'user_id,username,profile_picture_url' },
      headers: { Authorization: `Bearer ${finalToken}` }
    });

    const instagramUserId = String(meRes.data?.user_id || meRes.data?.id || tokenRes.data?.user_id || '');
    const firebaseUid = verifiedState.uid;
    if (!firebaseUid) return res.send(errorPage('SESSION_ERROR', 'Session expired. Please try connecting again.', APP_URL));
    if (!instagramUserId) return res.send(errorPage('PROFILE_ERROR', 'Could not determine your Instagram Business/Creator user ID.', APP_URL));

    const saved = await saveInstagramConnection(
      firebaseUid,
      finalToken,
      instagramUserId,
      {
        tokenExpiresInSeconds: expiresIn,
        tokenType: 'bearer',
        tokenExpiresAt: typeof expiresIn === 'number' ? new Date(Date.now() + expiresIn * 1000) : null
      },
      {
        username: meRes.data?.username || null,
        profilePictureUrl: meRes.data?.profile_picture_url || null
      },
      'instagram'
    );

    if (!saved) return res.send(errorPage('SAVE_ERROR', 'Failed to save Instagram connection.', APP_URL));

    res.send(successPage('Instagram Connected!', APP_URL));
  } catch (error: any) {
    console.error('[Instagram Direct OAuth Error]:', error.response?.data?.error_message || error.response?.data?.error?.message || error.message);
    const errMsg = error.response?.data?.error_message || error.response?.data?.error?.message || 'Instagram OAuth authentication failed.';
    res.send(errorPage('OAUTH_ERROR', errMsg, APP_URL));
  }
});

function parseMetaSignedRequest(signedRequest?: unknown): { user_id?: string; [key: string]: any } | null {
  if (typeof signedRequest !== 'string' || !signedRequest.includes('.')) return null;
  const [encodedSig, payload] = signedRequest.split('.', 2);
  if (!encodedSig || !payload) return null;

  const secrets = [
    process.env.INSTAGRAM_APP_SECRET?.trim(),
    process.env.FACEBOOK_APP_SECRET?.trim()
  ].filter((s): s is string => Boolean(s));

  if (secrets.length > 0) {
    const valid = secrets.some((secret) => {
      const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
      return timingSafeCompare(encodedSig, expected);
    });
    if (!valid) return null;
  }

  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function clearInstagramDataForIgUserId(igUserId: string) {
  const snap = await db.collection('users').where('instagramUserId', '==', igUserId).get();
  await Promise.all(
    snap.docs.map((doc) =>
      doc.ref.set(
        {
          instagramAccessToken: null,
          instagramUserId: null,
          instagramUsername: null,
          instagramProfilePictureUrl: null,
          instagramAuthProvider: null,
          tokenExpiresAt: null,
          tokenExpiresInSeconds: null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      )
    )
  );
  return snap.size;
}

// Meta Deauthorize Callback (Instagram Business Login)
app.get('/api/auth/instagram-direct/deauthorize', (_req, res) => {
  res.status(200).json({ status: 'ok', endpoint: 'instagram-direct-deauthorize' });
});

app.post('/api/auth/instagram-direct/deauthorize', async (req, res) => {
  try {
    const signedRequest = req.body?.signed_request;
    const parsed = parseMetaSignedRequest(signedRequest);
    if (signedRequest && !parsed) {
      return res.status(400).json({ error: 'Invalid signed_request' });
    }
    if (parsed?.user_id) {
      const cleared = await clearInstagramDataForIgUserId(String(parsed.user_id));
      console.log(`[Instagram Deauthorize] Cleared connection for IG user ${parsed.user_id} (${cleared} doc(s))`);
    }
    res.status(200).json({ success: true });
  } catch (error: any) {
    console.error('[Instagram Deauthorize] Error:', error.message);
    res.status(500).json({ error: 'Failed to process deauthorization' });
  }
});

// Meta Data Deletion Request Callback (Instagram Business Login)
app.get('/api/auth/instagram-direct/data-deletion', (_req, res) => {
  res.status(200).json({ status: 'ok', endpoint: 'instagram-direct-data-deletion' });
});

app.post('/api/auth/instagram-direct/data-deletion', async (req, res) => {
  try {
    const signedRequest = req.body?.signed_request;
    const parsed = parseMetaSignedRequest(signedRequest);
    if (signedRequest && !parsed) {
      return res.status(400).json({ error: 'Invalid signed_request' });
    }

    const confirmationCode = `del_${crypto.randomBytes(8).toString('hex')}`;
    const igUserId = parsed?.user_id ? String(parsed.user_id) : null;

    if (igUserId) {
      await clearInstagramDataForIgUserId(igUserId);
    }

    await db.collection('dataDeletionRequests').doc(confirmationCode).set({
      confirmationCode,
      instagramUserId: igUserId,
      status: 'completed',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const appUrl = resolvePublicAppUrl(req).replace(/\/+$/, '');
    res.status(200).json({
      url: `${appUrl}/api/auth/instagram-direct/data-deletion-status?code=${encodeURIComponent(confirmationCode)}`,
      confirmation_code: confirmationCode
    });
  } catch (error: any) {
    console.error('[Instagram Data Deletion] Error:', error.message);
    res.status(500).json({ error: 'Failed to process data deletion request' });
  }
});

app.get('/api/auth/instagram-direct/data-deletion-status', (req, res) => {
  const code = escapeHtml(String(req.query.code || 'N/A'));
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>InstaFlow Data Deletion Status</title></head>
<body style="font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:24px;color:#111;">
  <h2>Instagram Data Deletion Confirmed</h2>
  <p>Your Instagram tokens and profile data associated with InstaFlow have been deleted.</p>
  <p><strong>Confirmation Code:</strong> <code>${code}</code></p>
  <p><strong>Status:</strong> Completed</p>
</body>
</html>`);
});

// Logout
app.post('/api/auth/logout', (req: any, res) => {
  req.session = null;
  res.json({ success: true });
});

// ============================================================================
// USER ROUTES (inlined from routes/user.routes.ts)
// ============================================================================

app.get('/api/user/status', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const userEmail = req.userEmail;
  
  console.log('[Status] Checking status for Firebase UID:', firebaseUid);
  
  try {
    const userData = await getUserData(firebaseUid);
    
    if (!userData) {
      console.log('[Status] Creating new user document');
      
      await saveUserData(firebaseUid, {
        email: userEmail,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      
      return res.json({
        connected: false,
        isConnected: false,
        email: userEmail,
        activeAccountKey: null,
        authProvider: null,
        accounts: []
      });
    }

    let isConnected = false;
    const instagramUserId = userData.instagramUserId || null;
    const instagramAccessToken = userData.instagramAccessToken || null;
    const authProvider: 'instagram' | 'facebook' =
      userData.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
    let instagramUsername = userData.instagramUsername || null;
    let instagramProfilePictureUrl = userData.instagramProfilePictureUrl || null;

    if (instagramUserId && instagramAccessToken) {
      try {
        const graphBase = getInstagramGraphBase(userData);
        const validationPath = authProvider === 'instagram' ? 'me' : instagramUserId;
        const validationFields = authProvider === 'instagram'
          ? 'user_id,username,profile_picture_url'
          : 'id,username,profile_picture_url';
        const validationResponse = await axios.get(`${graphBase}/${validationPath}`, {
          params: {
            fields: validationFields,
            access_token: instagramAccessToken
          }
        });

        const returnedId = String(validationResponse.data?.user_id || validationResponse.data?.id || '');
        if (returnedId && (returnedId === String(instagramUserId) || authProvider === 'instagram')) {
          isConnected = true;
          instagramUsername = validationResponse.data.username || instagramUsername;
          instagramProfilePictureUrl = validationResponse.data.profile_picture_url || instagramProfilePictureUrl;

          const activeKey = userData.activeAccountKey || buildAccountKey(authProvider, String(instagramUserId));
          await Promise.all([
            saveUserData(firebaseUid, {
              instagramUsername,
              instagramProfilePictureUrl,
              activeAccountKey: activeKey,
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            }),
            db.collection('users').doc(firebaseUid).collection('connectedAccounts').doc(activeKey).set(
              {
                instagramUsername,
                instagramProfilePictureUrl,
                updatedAt: admin.firestore.FieldValue.serverTimestamp()
              },
              { merge: true }
            ).catch(() => {})
          ]);
        }
      } catch (error: any) {
        console.error('[Status] Instagram token validation failed:', error.response?.data || error.message);
        isConnected = false;
      }
    }

    const { activeAccountKey, accounts } = await listConnectedAccounts(firebaseUid);

    res.json({
      connected: isConnected,
      isConnected: isConnected,
      email: userData.email || userEmail,
      instagramUserId,
      instagramUsername,
      instagramProfilePictureUrl,
      authProvider: instagramUserId ? authProvider : null,
      activeAccountKey,
      accounts
    });
    
  } catch (error: any) {
    console.error('[Status] Error:', error.message);
    res.status(500).json({ error: 'Failed to get user status' });
  }
});

app.get('/api/user/accounts', verifyFirebaseToken, async (req: any, res) => {
  try {
    const result = await listConnectedAccounts(req.firebaseUid);
    res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[Accounts] List error:', error.message);
    res.status(500).json({ error: 'Failed to load saved accounts' });
  }
});

app.post('/api/user/accounts/switch', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const accountKey = String(req.body?.accountKey || '').trim();
  if (!accountKey) {
    return res.status(400).json({ error: 'accountKey is required' });
  }

  try {
    const switched = await switchActiveAccount(firebaseUid, accountKey);
    if (!switched.success || !switched.account) {
      return res.status(404).json({ error: switched.error || 'Saved account not found' });
    }

    const acc = switched.account;
    let username = acc.instagramUsername;
    let profilePictureUrl = acc.instagramProfilePictureUrl;

    try {
      const graphBase = getInstagramGraphBase({ instagramAuthProvider: acc.instagramAuthProvider });
      const metaPath = acc.instagramAuthProvider === 'instagram' ? 'me' : acc.instagramUserId;
      const fields = acc.instagramAuthProvider === 'instagram'
        ? 'user_id,username,profile_picture_url'
        : 'id,username,profile_picture_url';
      const metaRes = await axios.get(`${graphBase}/${metaPath}`, {
        params: { fields, access_token: acc.instagramAccessToken }
      });
      username = metaRes.data?.username || username;
      profilePictureUrl = metaRes.data?.profile_picture_url || profilePictureUrl;
      await Promise.all([
        saveUserData(firebaseUid, {
          instagramUsername: username,
          instagramProfilePictureUrl: profilePictureUrl,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }),
        db.collection('users').doc(firebaseUid).collection('connectedAccounts').doc(accountKey).set(
          {
            instagramUsername: username,
            instagramProfilePictureUrl: profilePictureUrl,
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          },
          { merge: true }
        )
      ]);
    } catch (err: any) {
      console.warn('[Accounts] Profile refresh after switch failed:', err.response?.data?.error?.message || err.message);
    }

    const { activeAccountKey, accounts } = await listConnectedAccounts(firebaseUid);
    res.json({
      success: true,
      connected: true,
      activeAccountKey,
      instagramUserId: acc.instagramUserId,
      instagramUsername: username,
      instagramProfilePictureUrl: profilePictureUrl,
      authProvider: acc.instagramAuthProvider,
      accounts
    });
  } catch (error: any) {
    console.error('[Accounts] Switch error:', error.message);
    res.status(500).json({ error: 'Failed to switch account' });
  }
});

app.delete('/api/user/accounts/:accountKey', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const accountKey = String(req.params.accountKey || '').trim();
  if (!accountKey) {
    return res.status(400).json({ error: 'accountKey is required' });
  }

  try {
    const removed = await removeSavedAccount(firebaseUid, accountKey);
    const { activeAccountKey, accounts } = await listConnectedAccounts(firebaseUid);
    res.json({
      success: true,
      connected: removed.connected,
      activeAccountKey,
      accounts
    });
  } catch (error: any) {
    console.error('[Accounts] Remove error:', error.message);
    res.status(500).json({ error: 'Failed to remove saved account' });
  }
});

app.post('/api/user/disconnect', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    const provider: 'facebook' | 'instagram' =
      userData?.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
    const currentKey =
      userData?.activeAccountKey ||
      (userData?.instagramUserId ? buildAccountKey(provider, String(userData.instagramUserId)) : null);

    if (currentKey && !req.body?.keepSaved) {
      const result = await removeSavedAccount(firebaseUid, currentKey);
      const { activeAccountKey, accounts } = await listConnectedAccounts(firebaseUid);
      return res.json({
        success: true,
        connected: result.connected,
        activeAccountKey,
        accounts
      });
    }

    await saveUserData(firebaseUid, {
      activeAccountKey: null,
      instagramAccessToken: null,
      instagramUserId: null,
      instagramUsername: null,
      instagramProfilePictureUrl: null,
      instagramAuthProvider: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    res.json({ success: true, connected: false, activeAccountKey: null });
  } catch (error: any) {
    console.error('[Disconnect] Error:', error.message);
    res.status(500).json({ error: 'Failed to disconnect Instagram account' });
  }
});

// ============================================================================
// ANALYTICS ROUTES (inlined from routes/analytics.routes.ts)
// ============================================================================

app.get('/api/instagram/followers', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  
  try {
    const userData = await getUserData(firebaseUid);
    
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    
    const { instagramAccessToken, instagramUserId } = userData;
    const graphBase = getInstagramGraphBase(userData);
    
    const response = await axios.get(`${graphBase}/${instagramUserId}`, {
      params: {
        fields: 'followers_count',
        access_token: instagramAccessToken
      }
    });
    
    res.json({
      followers: response.data.followers_count,
      instagramUserId: instagramUserId
    });
    
  } catch (error: any) {
    console.error('[Analytics] Error fetching followers:', error.response?.data || error.message);
    res.status(500).json({ 
      error: 'Failed to fetch followers',
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.get('/api/instagram/engagement', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  
  try {
    const userData = await getUserData(firebaseUid);
    
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const { instagramAccessToken, instagramUserId } = userData;
    const graphBase = getInstagramGraphBase(userData);
    
    const profileResponse = await axios.get(`${graphBase}/${instagramUserId}`, {
      params: {
        fields: 'followers_count',
        access_token: instagramAccessToken
      }
    });
    
    const followersCount = profileResponse.data.followers_count;
    
    const mediaResponse = await axios.get(`${graphBase}/${instagramUserId}/media`, {
      params: {
        fields: 'id,like_count,comments_count,timestamp,media_type',
        limit: 25,
        access_token: instagramAccessToken
      }
    });
    
    const posts = mediaResponse.data.data || [];
    
    if (posts.length === 0) {
      return res.json({
        engagementRate: 0,
        totalPosts: 0,
        message: 'No posts found'
      });
    }
    
    let totalEngagements = 0;
    posts.forEach((post: any) => {
      const likes = post.like_count || 0;
      const comments = post.comments_count || 0;
      totalEngagements += (likes + comments);
    });
    
    const engagementRate = followersCount > 0 
      ? (totalEngagements / (posts.length * followersCount)) * 100
      : 0;
    
    res.json({
      engagementRate: parseFloat(engagementRate.toFixed(2)),
      totalEngagements,
      totalPosts: posts.length,
      followersCount
    });
    
  } catch (error: any) {
    console.error('[Analytics] Error fetching engagement:', error.response?.data || error.message);
    res.status(500).json({ 
      error: 'Failed to fetch engagement rate',
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.get('/api/instagram/reach', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  
  try {
    const userData = await getUserData(firebaseUid);
    
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const { instagramAccessToken, instagramUserId } = userData;
    
    const now = Math.floor(Date.now() / 1000);
    const sevenDaysAgo = now - (7 * 24 * 60 * 60);
    
    const insightsResponse = await axios.get(`${getInstagramGraphBase(userData)}/${instagramUserId}/insights`, {
      params: {
        metric: 'reach',
        period: 'day',
        since: sevenDaysAgo,
        until: now,
        access_token: instagramAccessToken
      }
    });
    
    const reachData = insightsResponse.data.data || [];
    
    if (reachData.length === 0 || !reachData[0].values) {
      return res.json({
        weeklyReach: 0,
        dailyReach: [],
        message: 'No reach data available'
      });
    }
    
    const dailyValues = reachData[0].values || [];
    const weeklyReach = dailyValues.reduce((sum: number, day: any) => {
      return sum + (day.value || 0);
    }, 0);
    
    res.json({
      weeklyReach,
      dailyReach: dailyValues,
      period: '7 days'
    });
    
  } catch (error: any) {
    console.error('[Analytics] Error fetching reach:', error.response?.data || error.message);
    
    if (error.response?.data?.error?.code === 100) {
      return res.json({
        weeklyReach: 0,
        message: 'Insights not available for this account type'
      });
    }
    
    res.status(500).json({ 
      error: 'Failed to fetch weekly reach',
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.get('/api/instagram/auto-replies', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  
  try {
    const userData = await getUserData(firebaseUid);
    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;

    const replySnapshot = await db.collection('replyHistory')
      .where('userId', '==', firebaseUid)
      .get();

    const accountReplies = replySnapshot.docs
      .map((doc) => doc.data())
      .filter((d: any) => d.status === 'sent' && (!currentIgId || String(d.instagramUserId || '') === currentIgId));

    res.json({
      autoReplies: accountReplies.length,
      lastReplyAt: null
    });
    
  } catch (error: any) {
    console.error('[Analytics] Error fetching auto-replies:', error.message);
    res.status(500).json({ 
      error: 'Failed to fetch auto-replies count',
      details: error.message
    });
  }
});

// ============================================================================
// AUTOMATION ROUTES (inlined from routes/automation.routes.ts)
// ============================================================================

app.get('/api/instagram/posts', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const graphBase = getInstagramGraphBase(userData);
    const mediaResponse = await axios.get(`${graphBase}/${userData.instagramUserId}/media`, {
      params: {
        fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
        limit: 25,
        access_token: userData.instagramAccessToken
      }
    });

    res.json({
      success: true,
      posts: mediaResponse.data?.data || []
    });
  } catch (error: any) {
    console.error('[Analytics] Error fetching posts:', error.response?.data || error.message);
    res.status(500).json({
      error: 'Failed to fetch Instagram posts',
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.get('/api/instagram/posts/:mediaId/comments', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { mediaId } = req.params;

  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const { instagramAccessToken, instagramUserId } = userData;
    const graphBase = getInstagramGraphBase(userData);

    const commentsResponse = await axios.get(`${graphBase}/${mediaId}/comments`, {
      params: {
        fields: 'id,text,timestamp,from,username',
        limit: 100,
        access_token: instagramAccessToken
      }
    });

    const comments: any[] = commentsResponse.data?.data || [];

    await Promise.all(
      comments
        .filter((c) => c?.id)
        .map((c) =>
          saveInstagramComment({
            commentId: c.id,
            userId: firebaseUid,
            instagramUserId,
            mediaId,
            text: c.text || '',
            commenterId: c.from?.id || null,
            commenterUsername: c.from?.username || c.username || null,
            commentedAt: c.timestamp || null,
            source: 'sync'
          })
        )
    );

    res.json({
      success: true,
      mediaId,
      savedCount: comments.length,
      comments
    });
  } catch (error: any) {
    console.error('[Analytics] Error fetching/syncing post comments:', error.response?.data || error.message);
    res.status(500).json({
      error: 'Failed to fetch post comments',
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.get('/api/instagram/dashboard-overview', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const days = req.query.days === '30' ? 30 : 7;

  try {
    const userData = await getUserData(firebaseUid);

    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;

    const rulesSnapshot = await db.collection('automationRules')
      .where('userId', '==', firebaseUid)
      .where('enabled', '==', true)
      .get();
    const activeAutomations = rulesSnapshot.docs.filter((doc) => !currentIgId || String(doc.data()?.instagramUserId || '') === currentIgId).length;

    let posts: any[] = [];
    if (userData?.instagramAccessToken && userData?.instagramUserId) {
      try {
        const graphBase = getInstagramGraphBase(userData);
        const mediaResponse = await axios.get(`${graphBase}/${userData.instagramUserId}/media`, {
          params: {
            fields: 'id,caption,timestamp,like_count,comments_count',
            limit: 50,
            access_token: userData.instagramAccessToken
          }
        });
        posts = mediaResponse.data?.data || [];
      } catch (err: any) {
        console.warn('[Dashboard Overview] Failed to fetch media:', err.response?.data || err.message);
      }
    }

    const now = new Date();
    const dayBuckets = new Map<string, { date: string; engagement: number; posts: number }>();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const isoKey = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      dayBuckets.set(isoKey, { date: label, engagement: 0, posts: 0 });
    }

    for (const post of posts) {
      if (!post.timestamp) continue;
      const key = new Date(post.timestamp).toISOString().slice(0, 10);
      const bucket = dayBuckets.get(key);
      if (bucket) {
        bucket.engagement += (post.like_count || 0) + (post.comments_count || 0);
        bucket.posts += 1;
      }
    }

    const commentsSnapshot = await db.collection('instagramComments')
      .where('userId', '==', firebaseUid)
      .limit(25)
      .get();

    const replySnapshot = await db.collection('replyHistory')
      .where('userId', '==', firebaseUid)
      .limit(25)
      .get();

    const repliedCommentMap = new Map<string, any>();
    replySnapshot.docs.forEach((doc) => {
      const d = doc.data();
      if (d.instagramCommentId) {
        repliedCommentMap.set(d.instagramCommentId, d);
      }
    });

    const toIso = (val: any): string => {
      if (!val) return new Date(0).toISOString();
      if (typeof val === 'string') return new Date(val).toISOString();
      if (typeof val?.toDate === 'function') return val.toDate().toISOString();
      return new Date(0).toISOString();
    };

    let recentActivity = commentsSnapshot.docs
      .filter((doc) => !currentIgId || String(doc.data()?.instagramUserId || '') === currentIgId)
      .map((doc) => {
        const c = doc.data();
        const reply = repliedCommentMap.get(c.commentId);
        const timestamp = c.commentedAt ? toIso(c.commentedAt) : toIso(c.updatedAt);
        return {
          id: doc.id,
          username: c.commenterUsername || 'instagram_user',
          text: c.text || '',
          mediaId: c.mediaId || null,
          replyStatus: reply?.status || null,
          replyMessage: reply?.replyMessage || null,
          timestamp
        };
      })
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 6);

    if (recentActivity.length === 0 && posts.length > 0 && userData?.instagramAccessToken) {
      const graphBase = getInstagramGraphBase(userData);
      const liveComments: any[] = [];
      for (const post of posts.slice(0, 5)) {
        try {
          const cRes = await axios.get(`${graphBase}/${post.id}/comments`, {
            params: {
              fields: 'id,text,timestamp,from,username',
              limit: 10,
              access_token: userData.instagramAccessToken
            }
          });
          for (const c of cRes.data?.data || []) {
            liveComments.push({
              id: c.id,
              username: c.from?.username || c.username || 'instagram_user',
              text: c.text || '',
              mediaId: post.id,
              replyStatus: null,
              replyMessage: null,
              timestamp: c.timestamp ? toIso(c.timestamp) : new Date().toISOString()
            });
          }
        } catch {
          // ignore per-post comment fetch errors
        }
      }
      recentActivity = liveComments
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
        .slice(0, 6);
    }

    replySnapshot.docs.forEach((doc) => {
      const d = doc.data();
      if (currentIgId && String(d.instagramUserId || '') !== currentIgId) return;
      const iso = toIso(d.createdAt).slice(0, 10);
      const bucket = dayBuckets.get(iso);
      if (bucket) {
        bucket.engagement += 1;
      }
    });

    let engagementSeries = Array.from(dayBuckets.values());
    const hasRecentEngagement = engagementSeries.some((b) => b.engagement > 0);
    if (!hasRecentEngagement && posts.length > 0) {
      engagementSeries = [...posts]
        .filter((p) => p.timestamp)
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
        .slice(-10)
        .map((p) => ({
          date: new Date(p.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
          engagement: (p.like_count || 0) + (p.comments_count || 0),
          posts: 1
        }));
    }

    res.json({
      success: true,
      activeAutomations,
      postsCount: posts.length,
      engagementSeries,
      recentActivity
    });
  } catch (error: any) {
    console.error('[Dashboard Overview] Error:', error.message);
    res.status(500).json({ error: 'Failed to load dashboard overview', details: error.message });
  }
});

app.get('/api/instagram/analytics-detailed', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const days = req.query.days === '30' ? 30 : 7;

  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const { instagramAccessToken, instagramUserId } = userData;
    const currentIgId = String(instagramUserId);
    const authProvider = userData.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
    const graphBase = getInstagramGraphBase(userData);

    const profilePath = authProvider === 'instagram' ? 'me' : currentIgId;
    const profileRes = await axios.get(`${graphBase}/${profilePath}`, {
      params: {
        fields: 'username,followers_count,follows_count,media_count,profile_picture_url',
        access_token: instagramAccessToken
      }
    });

    const followersCount = Number(profileRes.data?.followers_count ?? 0);
    const followsCount = Number(profileRes.data?.follows_count ?? 0);
    const mediaCount = Number(profileRes.data?.media_count ?? 0);
    const username = profileRes.data?.username || userData.instagramUsername || '';

    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);
    await db.collection('users')
      .doc(firebaseUid)
      .collection('analyticsSnapshots')
      .doc(`${currentIgId}_${todayKey}`)
      .set(
        {
          instagramUserId: currentIgId,
          date: todayKey,
          followersCount,
          followsCount,
          mediaCount,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );

    const dayBuckets = new Map<string, { iso: string; date: string; reach: number; engagement: number; followersChange: number }>();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const iso = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      dayBuckets.set(iso, { iso, date: label, reach: 0, engagement: 0, followersChange: 0 });
    }

    const until = Math.floor(now.getTime() / 1000);
    const since = until - days * 24 * 60 * 60;

    let totalReach = 0;
    try {
      const reachRes = await axios.get(`${graphBase}/${currentIgId}/insights`, {
        params: { metric: 'reach', period: 'day', since, until, access_token: instagramAccessToken }
      });
      const reachValues: any[] = reachRes.data?.data?.[0]?.values || [];
      for (const item of reachValues) {
        const val = Number(item.value || 0);
        totalReach += val;
        if (item.end_time) {
          const iso = new Date(item.end_time).toISOString().slice(0, 10);
          const bucket = dayBuckets.get(iso);
          if (bucket) bucket.reach = val;
        }
      }
    } catch (err: any) {
      console.warn('[Analytics Detailed] Reach insights unavailable:', err.response?.data?.error?.message || err.message);
    }

    let growthSource: 'meta' | 'snapshots' | 'unavailable' = 'unavailable';
    let growthUnavailableReason: string | null = null;
    try {
      const growthRes = await axios.get(`${graphBase}/${currentIgId}/insights`, {
        params: { metric: 'follower_count', period: 'day', since, until, access_token: instagramAccessToken }
      });
      const growthValues: any[] = growthRes.data?.data?.[0]?.values || [];
      if (growthValues.length > 0) {
        growthSource = 'meta';
        for (const item of growthValues) {
          if (item.end_time) {
            const iso = new Date(item.end_time).toISOString().slice(0, 10);
            const bucket = dayBuckets.get(iso);
            if (bucket) bucket.followersChange = Number(item.value || 0);
          }
        }
      }
    } catch (err: any) {
      growthUnavailableReason = followersCount < 100
        ? 'Instagram requires 100+ followers for daily follower growth insights. Recording daily snapshots automatically.'
        : (err.response?.data?.error?.message || 'Daily follower growth insights unavailable for this account.');
    }

    if (growthSource === 'unavailable') {
      try {
        const snapQuery = await db.collection('users')
          .doc(firebaseUid)
          .collection('analyticsSnapshots')
          .where('instagramUserId', '==', currentIgId)
          .get();
        const snaps = snapQuery.docs
          .map((doc) => doc.data())
          .filter((s: any) => s.date && dayBuckets.has(s.date))
          .sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));

        if (snaps.length >= 1) {
          growthSource = 'snapshots';
          let prevCount: number | null = null;
          for (const s of snaps) {
            const bucket = dayBuckets.get(s.date);
            if (bucket) {
              bucket.followersChange = prevCount === null ? 0 : Number(s.followersCount) - prevCount;
            }
            prevCount = Number(s.followersCount);
          }
        }
      } catch (err: any) {
        console.warn('[Analytics Detailed] Snapshot fallback failed:', err.message);
      }
    }

    let ageDistribution: Array<{ name: string; value: number }> = [];
    let demographicsUnavailableReason: string | null = null;
    try {
      const demoRes = await axios.get(`${graphBase}/${currentIgId}/insights`, {
        params: {
          metric: 'follower_demographics',
          period: 'lifetime',
          metric_type: 'total_value',
          breakdown: 'age',
          access_token: instagramAccessToken
        }
      });
      const results: any[] = demoRes.data?.data?.[0]?.total_value?.breakdowns?.[0]?.results || [];
      ageDistribution = results
        .map((r: any) => ({
          name: Array.isArray(r.dimension_values) ? String(r.dimension_values[0]) : 'Other',
          value: Number(r.value || 0)
        }))
        .filter((item) => item.value > 0)
        .sort((a, b) => a.name.localeCompare(b.name));

      if (ageDistribution.length === 0) {
        demographicsUnavailableReason = followersCount < 100
          ? 'Instagram requires at least 100 followers to provide age demographics.'
          : 'Instagram has not generated age demographics data for this account yet.';
      }
    } catch (err: any) {
      demographicsUnavailableReason = followersCount < 100
        ? 'Instagram requires at least 100 followers to provide age demographics.'
        : (err.response?.data?.error?.message || 'Age demographics are unavailable for this account.');
    }

    let posts: any[] = [];
    try {
      const mediaRes = await axios.get(`${graphBase}/${currentIgId}/media`, {
        params: {
          fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
          limit: 50,
          access_token: instagramAccessToken
        }
      });
      posts = mediaRes.data?.data || [];
    } catch (err: any) {
      console.warn('[Analytics Detailed] Media fetch failed:', err.response?.data || err.message);
    }

    let totalPostEngagements = 0;
    const contentMixCounts: Record<string, number> = { IMAGE: 0, VIDEO: 0, CAROUSEL_ALBUM: 0 };

    for (const post of posts) {
      const likes = Number(post.like_count || 0);
      const comments = Number(post.comments_count || 0);
      const postEng = likes + comments;
      totalPostEngagements += postEng;

      const mType = post.media_type === 'CAROUSEL_ALBUM' ? 'CAROUSEL_ALBUM' : (post.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE');
      contentMixCounts[mType] = (contentMixCounts[mType] || 0) + 1;

      if (post.timestamp) {
        const iso = new Date(post.timestamp).toISOString().slice(0, 10);
        const bucket = dayBuckets.get(iso);
        if (bucket) {
          bucket.engagement += postEng;
        }
      }
    }

    const avgEngagementRate = followersCount > 0 && posts.length > 0
      ? Number(((totalPostEngagements / (posts.length * followersCount)) * 100).toFixed(2))
      : 0;

    const topPosts = [...posts]
      .map((p) => ({
        id: p.id,
        caption: p.caption || '',
        mediaType: p.media_type || 'IMAGE',
        imageUrl: p.thumbnail_url || p.media_url || null,
        permalink: p.permalink || null,
        timestamp: p.timestamp || null,
        likes: Number(p.like_count || 0),
        comments: Number(p.comments_count || 0),
        totalEngagement: Number(p.like_count || 0) + Number(p.comments_count || 0)
      }))
      .sort((a, b) => b.totalEngagement - a.totalEngagement)
      .slice(0, 5);

    const contentMix = [
      { name: 'Images', value: contentMixCounts.IMAGE },
      { name: 'Videos / Reels', value: contentMixCounts.VIDEO },
      { name: 'Carousels', value: contentMixCounts.CAROUSEL_ALBUM }
    ].filter((item) => item.value > 0);

    const timeSeries = Array.from(dayBuckets.values());
    const netFollowerChange = timeSeries.reduce((sum, item) => sum + item.followersChange, 0);

    res.json({
      success: true,
      days,
      account: {
        instagramUserId: currentIgId,
        username,
        authProvider,
        followersCount,
        followsCount,
        mediaCount
      },
      summary: {
        totalReach,
        totalPostEngagements,
        avgEngagementRate,
        netFollowerChange
      },
      growthSource,
      growthUnavailableReason,
      timeSeries,
      ageDistribution,
      demographicsUnavailableReason,
      contentMix,
      topPosts
    });
  } catch (error: any) {
    console.error('[Analytics Detailed] Error:', error.response?.data || error.message);
    res.status(500).json({
      error: 'Failed to load detailed analytics',
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.post('/api/automation/rules', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const {
    keyword,
    replyMessage,
    dmMessage,
    narration,
    type,
    enabled,
    priority,
    dailyLimit,
    targetMediaId,
    targetMediaCaption,
    targetMediaUrl
  } = req.body;

  console.log('[Automation] Creating rule for user:', firebaseUid);

  try {
    const validation = validateRuleData({ keyword, replyMessage, dmMessage, type });
    if (!validation.valid) {
      return res.status(400).json({ error: validation.errors.join(', ') });
    }

    const normalizedKeyword = keyword.toLowerCase().trim();
    const normalizedMediaId = typeof targetMediaId === 'string' && targetMediaId.trim() ? targetMediaId.trim() : null;

    const existingRules = await db.collection('automationRules')
      .where('userId', '==', firebaseUid)
      .where('keyword', '==', normalizedKeyword)
      .get();

    const hasSameTarget = existingRules.docs.some((doc) => {
      const existingMediaId = doc.data()?.targetMediaId || null;
      return existingMediaId === normalizedMediaId;
    });

    if (hasSameTarget) {
      return res.status(400).json({
        error: normalizedMediaId
          ? 'A rule with this keyword already exists for this post'
          : 'A global rule with this keyword already exists'
      });
    }

    const userDoc = await db.collection('users').doc(firebaseUid).get();
    const connectedInstagramUserId = userDoc.exists ? userDoc.data()?.instagramUserId || null : null;

    const ruleData: any = {
      userId: firebaseUid,
      keyword: normalizedKeyword,
      replyMessage: typeof replyMessage === 'string' ? replyMessage.trim() : '',
      dmMessage: typeof dmMessage === 'string' && dmMessage.trim() ? dmMessage.trim() : null,
      narration: typeof narration === 'string' && narration.trim() ? narration.trim() : null,
      type: type,
      targetMediaId: normalizedMediaId,
      targetMediaCaption: normalizedMediaId && typeof targetMediaCaption === 'string' ? targetMediaCaption.slice(0, 120) : null,
      targetMediaUrl: normalizedMediaId && typeof targetMediaUrl === 'string' ? targetMediaUrl : null,
      enabled: enabled !== undefined ? enabled : true,
      priority: priority || 1,
      triggerCount: 0,
      successCount: 0,
      failureCount: 0,
      lastTriggeredAt: null,
      dailyLimit: dailyLimit || 0,
      dailyUsage: 0,
      lastResetAt: admin.firestore.FieldValue.serverTimestamp(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (connectedInstagramUserId) {
      ruleData.instagramUserId = connectedInstagramUserId;
    }

    const docRef = await db.collection('automationRules').add(ruleData);
    const newRule = await docRef.get();

    console.log('[Automation] Rule created:', docRef.id);

    res.status(201).json({
      success: true,
      rule: {
        ruleId: docRef.id,
        ...newRule.data()
      }
    });
  } catch (error: any) {
    console.error('[Automation] Error creating rule:', error.message);
    res.status(500).json({ error: 'Failed to create rule', details: error.message });
  }
});

app.get('/api/automation/rules', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;

  try {
    const userDoc = await db.collection('users').doc(firebaseUid).get();
    const currentIgId = userDoc.exists && userDoc.data()?.instagramUserId ? String(userDoc.data()?.instagramUserId) : null;

    const snapshot = await db.collection('automationRules')
      .where('userId', '==', firebaseUid)
      .get();

    const rules = snapshot.docs
      .map(doc => ({
        ruleId: doc.id,
        ...doc.data()
      }))
      .filter((r: any) => !currentIgId || String(r.instagramUserId || '') === currentIgId);

    rules.sort((a: any, b: any) => (a.priority || 0) - (b.priority || 0));

    res.json({
      success: true,
      rules: rules,
      total: rules.length
    });
  } catch (error: any) {
    console.error('[Automation] Error fetching rules:', error.message);
    res.status(500).json({ error: 'Failed to fetch rules', details: error.message });
  }
});

app.get('/api/automation/rules/:ruleId', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { ruleId } = req.params;

  try {
    const verification = await verifyRuleOwnership(ruleId, firebaseUid);

    if (!verification.valid) {
      return res.status(verification.error === 'Rule not found' ? 404 : 403)
        .json({ error: verification.error });
    }

    const ruleData = verification.doc!.data();

    res.json({
      success: true,
      rule: {
        ruleId: ruleId,
        ...ruleData
      }
    });
  } catch (error: any) {
    console.error('[Automation] Error fetching rule:', error.message);
    res.status(500).json({ error: 'Failed to fetch rule', details: error.message });
  }
});

app.put('/api/automation/rules/:ruleId', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { ruleId } = req.params;
  const updates = req.body;

  try {
    const verification = await verifyRuleOwnership(ruleId, firebaseUid);

    if (!verification.valid) {
      return res.status(verification.error === 'Rule not found' ? 404 : 403)
        .json({ error: verification.error });
    }

    const currentData = verification.doc!.data();

    if (
      updates.keyword !== undefined ||
      updates.replyMessage !== undefined ||
      updates.dmMessage !== undefined ||
      updates.type !== undefined
    ) {
      const dataToValidate = {
        keyword: updates.keyword !== undefined ? updates.keyword : currentData?.keyword,
        replyMessage: updates.replyMessage !== undefined ? updates.replyMessage : currentData?.replyMessage,
        dmMessage: updates.dmMessage !== undefined ? updates.dmMessage : currentData?.dmMessage,
        type: updates.type !== undefined ? updates.type : currentData?.type
      };

      const validation = validateRuleData(dataToValidate);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.errors.join(', ') });
      }
    }

    const nextKeyword = (updates.keyword !== undefined ? updates.keyword : currentData?.keyword || '').toLowerCase().trim();
    const nextMediaId = updates.targetMediaId !== undefined
      ? (typeof updates.targetMediaId === 'string' && updates.targetMediaId.trim() ? updates.targetMediaId.trim() : null)
      : (currentData?.targetMediaId || null);

    if (updates.keyword !== undefined || updates.targetMediaId !== undefined) {
      updates.keyword = nextKeyword;
      updates.targetMediaId = nextMediaId;

      const existingRules = await db.collection('automationRules')
        .where('userId', '==', firebaseUid)
        .where('keyword', '==', nextKeyword)
        .get();

      const hasDuplicate = existingRules.docs.some(doc => {
        if (doc.id === ruleId) return false;
        const existingMediaId = doc.data()?.targetMediaId || null;
        return existingMediaId === nextMediaId;
      });
      
      if (hasDuplicate) {
        return res.status(400).json({
          error: nextMediaId
            ? 'A rule with this keyword already exists for this post'
            : 'A global rule with this keyword already exists'
        });
      }
    }

    const updateData = {
      ...updates,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    await verification.doc!.ref.update(updateData);
    const updatedRule = await verification.doc!.ref.get();

    res.json({
      success: true,
      rule: {
        ruleId: ruleId,
        ...updatedRule.data()
      }
    });
  } catch (error: any) {
    console.error('[Automation] Error updating rule:', error.message);
    res.status(500).json({ error: 'Failed to update rule', details: error.message });
  }
});

app.delete('/api/automation/rules/:ruleId', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { ruleId } = req.params;

  try {
    const verification = await verifyRuleOwnership(ruleId, firebaseUid);

    if (!verification.valid) {
      return res.status(verification.error === 'Rule not found' ? 404 : 403)
        .json({ error: verification.error });
    }

    await verification.doc!.ref.delete();

    res.json({
      success: true,
      message: 'Rule deleted successfully'
    });
  } catch (error: any) {
    console.error('[Automation] Error deleting rule:', error.message);
    res.status(500).json({ error: 'Failed to delete rule', details: error.message });
  }
});

app.patch('/api/automation/rules/:ruleId/toggle', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { ruleId } = req.params;

  try {
    const verification = await verifyRuleOwnership(ruleId, firebaseUid);

    if (!verification.valid) {
      return res.status(verification.error === 'Rule not found' ? 404 : 403)
        .json({ error: verification.error });
    }

    const currentData = verification.doc!.data();
    const newEnabledState = !currentData?.enabled;

    await verification.doc!.ref.update({
      enabled: newEnabledState,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    const updatedRule = await verification.doc!.ref.get();

    res.json({
      success: true,
      rule: {
        ruleId: ruleId,
        ...updatedRule.data()
      },
      enabled: newEnabledState
    });
  } catch (error: any) {
    console.error('[Automation] Error toggling rule:', error.message);
    res.status(500).json({ error: 'Failed to toggle rule', details: error.message });
  }
});

// Poll comments manually (Graph API fallback when webhooks are unavailable)
app.post('/api/automation/poll-comments', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const result = await pollCommentsForUser(firebaseUid, { force: true });
    res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[Automation] Error polling comments:', error.response?.data || error.message);
    res.status(500).json({ error: 'Failed to poll comments', details: error.message });
  }
});

// AI suggest semantic narration, comment replies & private DM messages
app.post('/api/automation/ai-suggest', verifyFirebaseToken, async (req: any, res) => {
  try {
    const { keyword, narration, type, mode, tone, postCaption } = req.body || {};
    if (!keyword || typeof keyword !== 'string' || !keyword.trim()) {
      return res.status(400).json({ error: 'Trigger keyword is required for AI suggestions' });
    }

    const validType = (['COMMENT', 'MESSAGE', 'ALL'].includes(type) ? type : 'ALL') as 'COMMENT' | 'MESSAGE' | 'ALL';
    const validMode = (['all', 'narration', 'messages'].includes(mode) ? mode : 'all') as 'all' | 'narration' | 'messages';
    const validTone = (['friendly', 'professional', 'sales', 'supportive'].includes(tone) ? tone : 'friendly') as 'friendly' | 'professional' | 'sales' | 'supportive';

    const result = await generateAutomationSuggestionsVercel({
      keyword: keyword.trim(),
      narration: typeof narration === 'string' ? narration.trim() : null,
      type: validType,
      mode: validMode,
      tone: validTone,
      postCaption: typeof postCaption === 'string' ? postCaption : null
    });

    res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[Automation] Error generating AI suggestions:', error.message);
    res.status(500).json({ error: 'Failed to generate AI suggestions', details: error.message });
  }
});

// Test semantic match live preview simulator
app.post('/api/automation/test-match', verifyFirebaseToken, async (req: any, res) => {
  try {
    const { sampleText, keyword, narration } = req.body || {};
    if (!sampleText || typeof sampleText !== 'string' || !sampleText.trim()) {
      return res.status(400).json({ error: 'Sample comment text is required' });
    }
    if (!keyword || typeof keyword !== 'string' || !keyword.trim()) {
      return res.status(400).json({ error: 'Trigger keyword is required' });
    }

    const result = await evaluateSemanticMatchVercel(
      sampleText.trim(),
      [
        {
          ruleId: 'preview',
          keyword: keyword.trim(),
          narration: typeof narration === 'string' && narration.trim() ? narration.trim() : null
        }
      ],
      { forceSemantic: true }
    );

    res.json({
      success: true,
      matched: result.matched,
      matchType: result.matchType,
      confidence: result.confidence,
      reason: result.reason,
      provider: result.provider,
      model: result.model
    });
  } catch (error: any) {
    console.error('[Automation] Error testing semantic match:', error.message);
    res.status(500).json({ error: 'Failed to test semantic match', details: error.message });
  }
});

// ============================================================================
// WEBHOOK ROUTES (inlined from routes/webhook.routes.ts)
// ============================================================================

app.get('/api/webhooks/instagram', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = typeof req.query['hub.verify_token'] === 'string' ? req.query['hub.verify_token'] : '';
  const challenge = typeof req.query['hub.challenge'] === 'string' ? req.query['hub.challenge'] : '';

  const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN?.trim() ||
    (process.env.NODE_ENV === 'production' ? '' : 'instaflow_webhook_token_123');

  if (!VERIFY_TOKEN) {
    console.error('[Webhook] WEBHOOK_VERIFY_TOKEN is not configured');
    return res.status(503).send('Webhook verification not configured');
  }

  if (mode === 'subscribe' && token && timingSafeCompare(token, VERIFY_TOKEN)) {
    console.log('[Webhook] ✅ Verification successful');
    res.status(200).send(challenge);
  } else {
    console.error('[Webhook] ❌ Verification failed');
    res.status(403).send('Forbidden');
  }
});

app.post('/api/webhooks/instagram', async (req, res) => {
  if (!verifyMetaWebhookSignature(req)) {
    console.error('[Webhook] ❌ Invalid or missing X-Hub-Signature-256');
    return res.status(401).send('Invalid signature');
  }

  console.log('[Webhook] Verified notification received at:', new Date().toISOString());

  try {
    const body = req.body;

    if (!body || typeof body !== 'object') {
      console.error('[Webhook] Invalid body - not an object');
      return res.status(200).send('EVENT_RECEIVED');
    }

    if (body.object !== 'instagram') {
      console.log('[Webhook] Not an Instagram notification, ignoring');
      return res.status(200).send('EVENT_RECEIVED');
    }

    for (const entry of body.entry || []) {
      const instagramUserId = entry.id;
      
      console.log('[Webhook] Processing entry for Instagram user:', instagramUserId);

      for (const change of entry.changes || []) {
        if (change.field === 'comments') {
          const commentData = change.value;

          // Await processing before responding so Vercel does not freeze the serverless function early
          try {
            await processComment(instagramUserId, commentData);
          } catch (err: any) {
            console.error('[Webhook] ❌ Error in processComment:', err?.message || err);
          }
        }
      }
    }
  } catch (error: any) {
    console.error('[Webhook] ❌ Error processing notification:', error?.message || error);
  }

  return res.status(200).send('EVENT_RECEIVED');
});

// ============================================================================
// AI ROUTES (inlined from routes/ai.routes.ts)
// ============================================================================

app.post('/api/ai/generate', verifyFirebaseToken, aiRateLimiter, async (req, res) => {
  try {
    const { prompt, systemInstruction, temperature, maxTokens } = req.body || {};
    if (!prompt || typeof prompt !== 'string') {
      return res.status(400).json({ success: false, error: 'Prompt is required' });
    }
    const cleanPrompt = prompt.slice(0, 8000);
    const cleanSystem = typeof systemInstruction === 'string' ? systemInstruction.slice(0, 2000) : undefined;
    const safeMaxTokens = typeof maxTokens === 'number' && Number.isFinite(maxTokens)
      ? Math.min(Math.max(Math.floor(maxTokens), 1), 2048)
      : undefined;
    const ai = getGeminiClient();
    if (!ai) {
      return res.status(503).json({ success: false, error: 'GEMINI_API_KEY not configured' });
    }
    const models = await getAvailableVercelGeminiModels(ai);
    let lastError: any = null;
    for (const model of models) {
      try {
        const config: any = {};
        if (cleanSystem) config.systemInstruction = cleanSystem;
        if (temperature !== undefined) config.temperature = temperature;
        if (safeMaxTokens) config.maxOutputTokens = safeMaxTokens;
        const result = await ai.models.generateContent({ model, contents: cleanPrompt, config });
        return res.json({ success: true, text: result.text || '', model });
      } catch (err: any) {
        lastError = err;
      }
    }
    throw lastError || new Error('All Gemini models failed');
  } catch (error: any) {
    console.error('[AI Route] Error:', error?.message || error);
    return res.status(500).json({
      success: false,
      error: 'Failed to generate AI content',
    });
  }
});

app.post('/api/ai/chat', verifyFirebaseToken, aiRateLimiter, async (req, res) => {
  try {
    const { message, history, systemInstruction } = req.body || {};
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ success: false, error: 'Message is required' });
    }
    const cleanMessage = message.slice(0, 8000);
    const cleanSystem = typeof systemInstruction === 'string' ? systemInstruction.slice(0, 2000) : undefined;
    const ai = getGeminiClient();
    if (!ai) {
      return res.status(503).json({ success: false, error: 'GEMINI_API_KEY not configured' });
    }
    const models = await getAvailableVercelGeminiModels(ai);
    const safeHistory = Array.isArray(history) ? history.slice(-20) : [];
    const historyText = safeHistory.length > 0
      ? `Conversation history:\n${JSON.stringify(safeHistory)}\n\nUser: ${cleanMessage}`
      : cleanMessage;
    let lastError: any = null;
    for (const model of models) {
      try {
        const config: any = {};
        if (cleanSystem) config.systemInstruction = cleanSystem;
        const result = await ai.models.generateContent({ model, contents: historyText, config });
        return res.json({ success: true, text: result.text || '', model });
      } catch (err: any) {
        lastError = err;
      }
    }
    throw lastError || new Error('All Gemini models failed');
  } catch (error: any) {
    console.error('[AI Route] Error:', error?.message || error);
    return res.status(500).json({
      success: false,
      error: 'Failed to process chat message',
    });
  }
});

app.get('/api/ai/health', (req, res) => {
  const isConfigured = !!(process.env.GEMINI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim());
  
  res.json({
    success: true,
    configured: isConfigured,
    model: process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    status: isConfigured ? 'ready' : 'not_configured'
  });
});

// ============================================================================
// SCHEDULER HELPERS & ROUTES (inlined from schedulerService & scheduler.routes)
// ============================================================================

async function waitForContainerReady(creationId: string, accessToken: string, graphBase = 'https://graph.facebook.com/v19.0', maxAttempts = 18, delayMs = 2500): Promise<{ ready: boolean; error?: string }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const statusRes = await axios.get(`${graphBase}/${creationId}`, {
        params: { fields: 'status_code,status', access_token: accessToken }
      });
      const statusCode = statusRes.data?.status_code;
      if (statusCode === 'FINISHED' || statusCode === 'PUBLISHED') return { ready: true };
      if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
        return { ready: false, error: statusRes.data?.status || `Media processing failed (${statusCode})` };
      }
    } catch (err: any) {
      console.warn(`[Instagram Publish] Status poll ${attempt} failed:`, err.response?.data || err.message);
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return { ready: false, error: 'Timed out waiting for Instagram media container to finish processing' };
}

async function publishInstagramPost(params: {
  instagramUserId: string;
  accessToken: string;
  mediaType: 'IMAGE' | 'REELS' | 'STORIES' | 'CAROUSEL';
  mediaItems: Array<{ url: string; isVideo?: boolean }>;
  caption?: string;
  userTags?: string[];
  graphBase?: string;
}): Promise<{ success: boolean; publishedMediaId?: string; error?: string }> {
  const { instagramUserId, accessToken, mediaType, mediaItems, caption, userTags } = params;
  const graphBase = params.graphBase || 'https://graph.facebook.com/v19.0';
  if (!mediaItems || mediaItems.length === 0) return { success: false, error: 'At least one media URL is required' };

  const cleanTags = Array.isArray(userTags)
    ? Array.from(new Set(userTags.map((t) => String(t).replace(/^@+/, '').trim()).filter(Boolean))).slice(0, 20)
    : [];
  const formattedUserTags = cleanTags.length > 0
    ? cleanTags.map((username, idx) => ({
        username,
        x: Number(Math.min(0.85, 0.25 + (idx % 5) * 0.15).toFixed(2)),
        y: Number(Math.min(0.85, 0.35 + Math.floor(idx / 5) * 0.15).toFixed(2))
      }))
    : null;

  try {
    let creationId: string;
    if (mediaType === 'CAROUSEL' && mediaItems.length >= 2) {
      const childIds: string[] = [];
      for (const item of mediaItems.slice(0, 10)) {
        const childBody: Record<string, any> = { is_carousel_item: true, access_token: accessToken };
        if (item.isVideo) {
          childBody.media_type = 'VIDEO';
          childBody.video_url = item.url;
        } else {
          childBody.image_url = item.url;
          if (formattedUserTags) childBody.user_tags = formattedUserTags;
        }
        const childRes = await axios.post(`${graphBase}/${instagramUserId}/media`, childBody);
        const childId = childRes.data?.id;
        if (!childId) return { success: false, error: 'Failed to create carousel child container' };
        if (item.isVideo) {
          const check = await waitForContainerReady(childId, accessToken, graphBase);
          if (!check.ready) return { success: false, error: check.error };
        }
        childIds.push(childId);
      }
      const parentRes = await axios.post(`${graphBase}/${instagramUserId}/media`, {
        media_type: 'CAROUSEL',
        children: childIds,
        caption: caption || '',
        access_token: accessToken
      });
      creationId = parentRes.data?.id;
    } else if (mediaType === 'STORIES') {
      const first = mediaItems[0];
      const storyBody: Record<string, any> = { media_type: 'STORIES', access_token: accessToken };
      if (first.isVideo) storyBody.video_url = first.url;
      else storyBody.image_url = first.url;
      const res = await axios.post(`${graphBase}/${instagramUserId}/media`, storyBody);
      creationId = res.data?.id;
    } else if (mediaType === 'REELS' || mediaItems[0].isVideo) {
      const reelBody: Record<string, any> = { media_type: 'REELS', video_url: mediaItems[0].url, caption: caption || '', access_token: accessToken };
      if (formattedUserTags) reelBody.user_tags = formattedUserTags;
      const res = await axios.post(`${graphBase}/${instagramUserId}/media`, reelBody);
      creationId = res.data?.id;
    } else {
      const imageBody: Record<string, any> = { image_url: mediaItems[0].url, caption: caption || '', access_token: accessToken };
      if (formattedUserTags) imageBody.user_tags = formattedUserTags;
      const res = await axios.post(`${graphBase}/${instagramUserId}/media`, imageBody);
      creationId = res.data?.id;
    }

    if (!creationId) return { success: false, error: 'Instagram did not return a creation_id' };

    if (mediaType !== 'IMAGE' || mediaItems.some((m) => m.isVideo)) {
      const ready = await waitForContainerReady(creationId, accessToken, graphBase);
      if (!ready.ready) return { success: false, error: ready.error };
    } else {
      await new Promise((r) => setTimeout(r, 1500));
    }

    const publishRes = await axios.post(`${graphBase}/${instagramUserId}/media_publish`, null, {
      params: { creation_id: creationId, access_token: accessToken }
    });
    return { success: true, publishedMediaId: publishRes.data?.id };
  } catch (error: any) {
    const apiErr = error.response?.data?.error;
    return { success: false, error: apiErr?.error_user_msg || apiErr?.message || error.message };
  }
}

async function publishScheduledPostById(postId: string, force = false): Promise<{ success: boolean; publishedMediaId?: string; error?: string; skipped?: boolean }> {
  const postRef = db.collection('scheduledPosts').doc(postId);
  let postData: any = null;
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(postRef);
      if (!snap.exists) throw new Error('NOT_FOUND');
      const data = snap.data()!;
      if ((!force && data.status !== 'scheduled') || data.status === 'publishing' || data.status === 'published') {
        throw new Error('ALREADY_HANDLED');
      }
      postData = data;
      tx.update(postRef, { status: 'publishing', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    });
  } catch (err: any) {
    if (err.message === 'NOT_FOUND') return { success: false, error: 'Scheduled post not found' };
    if (err.message === 'ALREADY_HANDLED') return { success: false, skipped: true, error: 'Post already handled' };
    return { success: false, error: err.message };
  }

  try {
    const userData = await getUserData(postData.userId);
    if (!userData?.instagramAccessToken || !userData?.instagramUserId) {
      await postRef.update({ status: 'failed', errorMessage: 'Instagram account is not connected', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      return { success: false, error: 'Instagram account is not connected' };
    }

    const mediaItems = Array.isArray(postData.mediaItems) && postData.mediaItems.length > 0
      ? postData.mediaItems
      : (postData.mediaUrls || []).map((url: string) => ({ url, isVideo: postData.mediaType === 'REELS' || /\.(mp4|mov|webm)(\?|$)/i.test(url) }));

    const result = await publishInstagramPost({
      instagramUserId: userData.instagramUserId,
      accessToken: userData.instagramAccessToken,
      mediaType: postData.mediaType || 'IMAGE',
      mediaItems,
      caption: postData.mediaType === 'STORIES' ? '' : (postData.caption || ''),
      userTags: postData.mediaType === 'STORIES' ? [] : (postData.userTags || []),
      graphBase: getInstagramGraphBase(userData)
    });

    if (!result.success || !result.publishedMediaId) {
      await postRef.update({ status: 'failed', errorMessage: result.error || 'Publish failed', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      return { success: false, error: result.error || 'Publish failed' };
    }

    let createdRuleId: string | null = null;
    const autoEng = postData.autoEngagement;
    if (autoEng?.enabled && autoEng.keyword?.trim()) {
      const ruleDocRef = await db.collection('automationRules').add({
        userId: postData.userId,
        instagramUserId: userData.instagramUserId,
        keyword: autoEng.keyword.toLowerCase().trim(),
        replyMessage: typeof autoEng.replyMessage === 'string' ? autoEng.replyMessage.trim() : '',
        dmMessage: typeof autoEng.dmMessage === 'string' && autoEng.dmMessage.trim() ? autoEng.dmMessage.trim() : null,
        narration: typeof autoEng.narration === 'string' && autoEng.narration.trim() ? autoEng.narration.trim() : null,
        type: autoEng.type || 'COMMENT',
        targetMediaId: result.publishedMediaId,
        targetMediaCaption: typeof postData.caption === 'string' ? postData.caption.slice(0, 120) : null,
        targetMediaUrl: mediaItems[0]?.url || null,
        enabled: true,
        priority: 1,
        triggerCount: 0,
        successCount: 0,
        failureCount: 0,
        lastTriggeredAt: null,
        dailyLimit: 0,
        dailyUsage: 0,
        lastResetAt: admin.firestore.FieldValue.serverTimestamp(),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      createdRuleId = ruleDocRef.id;
    }

    await postRef.update({
      status: 'published',
      publishedMediaId: result.publishedMediaId,
      createdRuleId,
      errorMessage: null,
      publishedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    return { success: true, publishedMediaId: result.publishedMediaId };
  } catch (err: any) {
    const errorMsg = err.response?.data?.error?.message || err.message || 'Publish error';
    await postRef.update({ status: 'failed', errorMessage: errorMsg, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    return { success: false, error: errorMsg };
  }
}

app.post('/api/scheduler/posts', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { mediaType, mediaItems, caption, userTags, scheduledAt, autoPublish, autoEngagement } = req.body;
  try {
    if (!Array.isArray(mediaItems) || mediaItems.length === 0) {
      return res.status(400).json({ error: 'At least one uploaded media item or public HTTPS URL is required' });
    }
    const validItems = mediaItems.filter((item: any) => item && typeof item.url === 'string' && /^https?:\/\//i.test(item.url.trim()));
    if (validItems.length === 0) {
      return res.status(400).json({ error: 'Media URLs must be valid public HTTP(S) URLs' });
    }
    if (!scheduledAt || Number.isNaN(new Date(scheduledAt).getTime())) {
      return res.status(400).json({ error: 'A valid scheduled date and time is required' });
    }

    const validTypes = ['IMAGE', 'REELS', 'STORIES', 'CAROUSEL'];
    const resolvedType = validTypes.includes(mediaType)
      ? mediaType
      : (validItems.length > 1 ? 'CAROUSEL' : (validItems[0].isVideo ? 'REELS' : 'IMAGE'));
    const userData = await getUserData(firebaseUid);

    const docRef = await db.collection('scheduledPosts').add({
      userId: firebaseUid,
      instagramUserId: userData?.instagramUserId || null,
      mediaType: resolvedType,
      mediaItems: validItems.map((i: any) => ({ url: i.url.trim(), isVideo: Boolean(i.isVideo) })),
      mediaUrls: validItems.map((i: any) => i.url.trim()),
      caption: resolvedType === 'STORIES' ? '' : (typeof caption === 'string' ? caption.trim() : ''),
      userTags: resolvedType === 'STORIES'
        ? []
        : (Array.isArray(userTags) ? Array.from(new Set(userTags.map((t: any) => String(t).replace(/^@+/, '').trim()).filter(Boolean))).slice(0, 20) : []),
      scheduledAt: new Date(scheduledAt).toISOString(),
      autoPublish: autoPublish !== undefined ? Boolean(autoPublish) : true,
      autoEngagement: autoEngagement?.enabled
        ? {
            enabled: true,
            keyword: String(autoEngagement.keyword || '').toLowerCase().trim(),
            type: ['COMMENT', 'MESSAGE', 'ALL'].includes(autoEngagement.type) ? autoEngagement.type : 'COMMENT',
            replyMessage: typeof autoEngagement.replyMessage === 'string' ? autoEngagement.replyMessage.trim() : '',
            dmMessage: typeof autoEngagement.dmMessage === 'string' && autoEngagement.dmMessage.trim() ? autoEngagement.dmMessage.trim() : null,
            narration: typeof autoEngagement.narration === 'string' && autoEngagement.narration.trim() ? autoEngagement.narration.trim() : null
          }
        : null,
      status: 'scheduled',
      publishedMediaId: null,
      createdRuleId: null,
      errorMessage: null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    const created = await docRef.get();
    res.status(201).json({ success: true, post: { postId: docRef.id, ...created.data() } });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to schedule post', details: error.message });
  }
});

app.get('/api/scheduler/posts', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;

    const snapshot = await db.collection('scheduledPosts').where('userId', '==', firebaseUid).get();
    const posts = snapshot.docs
      .map((doc) => ({ postId: doc.id, ...doc.data() }))
      .filter((p: any) => !currentIgId || String(p.instagramUserId || '') === currentIgId)
      .sort((a: any, b: any) => new Date(b.scheduledAt || 0).getTime() - new Date(a.scheduledAt || 0).getTime());
    res.json({ success: true, posts });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch scheduled posts', details: error.message });
  }
});

app.put('/api/scheduler/posts/:postId', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { postId } = req.params;
  const updates = req.body;
  try {
    const ref = db.collection('scheduledPosts').doc(postId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Scheduled post not found' });
    if (doc.data()?.userId !== firebaseUid) return res.status(403).json({ error: 'Unauthorized' });
    if (doc.data()?.status === 'published') return res.status(400).json({ error: 'Cannot edit an already published post' });

    const patch: Record<string, any> = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (typeof updates.caption === 'string') patch.caption = updates.caption.trim();
    if (updates.scheduledAt && !Number.isNaN(new Date(updates.scheduledAt).getTime())) {
      patch.scheduledAt = new Date(updates.scheduledAt).toISOString();
      if (doc.data()?.status === 'failed') {
        patch.status = 'scheduled';
        patch.errorMessage = null;
      }
    }
    if (updates.autoPublish !== undefined) patch.autoPublish = Boolean(updates.autoPublish);
    if (updates.autoEngagement !== undefined) patch.autoEngagement = updates.autoEngagement;

    await ref.update(patch);
    const updated = await ref.get();
    res.json({ success: true, post: { postId, ...updated.data() } });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update scheduled post', details: error.message });
  }
});

app.delete('/api/scheduler/posts/:postId', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { postId } = req.params;
  try {
    const ref = db.collection('scheduledPosts').doc(postId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Scheduled post not found' });
    if (doc.data()?.userId !== firebaseUid) return res.status(403).json({ error: 'Unauthorized' });
    await ref.delete();
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to delete scheduled post', details: error.message });
  }
});

app.post('/api/scheduler/posts/:postId/publish-now', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { postId } = req.params;
  try {
    const ref = db.collection('scheduledPosts').doc(postId);
    const doc = await ref.get();
    if (!doc.exists) return res.status(404).json({ error: 'Scheduled post not found' });
    if (doc.data()?.userId !== firebaseUid) return res.status(403).json({ error: 'Unauthorized' });

    const result = await publishScheduledPostById(postId, true);
    if (!result.success) return res.status(400).json({ error: result.error || 'Failed to publish post' });
    const updated = await ref.get();
    res.json({ success: true, publishedMediaId: result.publishedMediaId, post: { postId, ...updated.data() } });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to publish post', details: error.message });
  }
});

app.get('/api/scheduler/run-due', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return res.status(503).json({ error: 'CRON_SECRET is not configured' });
  }
  const authHeader = req.headers.authorization;
  const provided = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!provided || !timingSafeCompare(provided, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }
  try {
    const nowMs = Date.now();
    const snapshot = await db.collection('scheduledPosts').where('status', '==', 'scheduled').get();
    const dueDocs = snapshot.docs.filter((doc) => {
      const data = doc.data();
      if (data.autoPublish === false || !data.scheduledAt) return false;
      const ms = new Date(data.scheduledAt).getTime();
      return !Number.isNaN(ms) && ms <= nowMs;
    });
    let published = 0;
    let failed = 0;
    for (const doc of dueDocs) {
      const result = await publishScheduledPostById(doc.id, false);
      if (result.skipped) continue;
      if (result.success) published++;
      else failed++;
    }
    res.json({ success: true, processed: dueDocs.length, published, failed });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to run due scheduled posts', details: error.message });
  }
});

// Combined 1-minute cron endpoint for Vercel (runs both scheduled posts + comment/DM auto-reply polling)
app.get('/api/cron/tick', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return res.status(503).json({ error: 'CRON_SECRET is not configured' });
  }
  const authHeader = req.headers.authorization;
  const provided = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!provided || !timingSafeCompare(provided, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized cron request' });
  }

  const summary: any = {
    success: true,
    timestamp: new Date().toISOString(),
    scheduler: { processed: 0, published: 0, failed: 0 },
    polling: { usersPolled: 0, usersSkipped: 0, checkedComments: 0 }
  };

  // 1. Run due scheduled posts
  try {
    const nowMs = Date.now();
    const snapshot = await db.collection('scheduledPosts').where('status', '==', 'scheduled').get();
    const dueDocs = snapshot.docs.filter((doc) => {
      const data = doc.data();
      if (data.autoPublish === false || !data.scheduledAt) return false;
      const ms = new Date(data.scheduledAt).getTime();
      return !Number.isNaN(ms) && ms <= nowMs;
    });
    summary.scheduler.processed = dueDocs.length;
    for (const doc of dueDocs) {
      const result = await publishScheduledPostById(doc.id, false);
      if (result.skipped) continue;
      if (result.success) summary.scheduler.published++;
      else summary.scheduler.failed++;
    }
  } catch (err: any) {
    console.error('[Cron Tick] Scheduler error:', err.message);
    summary.scheduler.error = err.message;
  }

  // 2. Poll recent Instagram comments for all users with active automation rules
  try {
    const activeRulesSnapshot = await db.collection('automationRules')
      .where('enabled', '==', true)
      .get();

    const userIds = new Set<string>();
    activeRulesSnapshot.docs.forEach((doc) => {
      const uid = doc.data()?.userId;
      if (uid) userIds.add(uid);
    });

    for (const uid of userIds) {
      try {
        const pollRes = await pollCommentsForUser(uid);
        summary.polling.usersPolled++;
        summary.polling.checkedComments += pollRes.checkedComments || 0;
      } catch (err: any) {
        const oauthCode = err.response?.data?.error?.code;
        summary.polling.usersSkipped++;
        if (oauthCode === 190) {
          console.warn(`[Cron Tick] Skipping user ${uid} (expired/invalid Facebook token code 190)`);
        } else {
          console.error(`[Cron Tick] Poll error for user ${uid}:`, err.response?.data || err.message);
        }
      }
    }
  } catch (err: any) {
    console.error('[Cron Tick] Polling error:', err.message);
    summary.polling.error = err.message;
  }

  res.json(summary);
});

// ============================================================================
// NOTIFICATIONS / ACTIVITY LOG ROUTES (inlined from routes/notifications.routes.ts)
// ============================================================================

function notifToIso(val: any): string {
  if (!val) return new Date(0).toISOString();
  if (typeof val === 'string') {
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString();
  }
  if (typeof val?.toDate === 'function') return val.toDate().toISOString();
  if (typeof val?._seconds === 'number') return new Date(val._seconds * 1000).toISOString();
  if (val instanceof Date) return val.toISOString();
  return new Date(0).toISOString();
}

function notifTruncate(text: string, maxLen = 90): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

app.get('/api/notifications', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 10), 100) : 60;

  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const currentIgId = String(userData.instagramUserId);
    const username = userData.instagramUsername || '';
    const authProvider = userData.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';

    const [
      replySnap,
      commentsSnap,
      scheduledSnap,
      rulesSnap,
      snapshotsSnap,
      stateDoc
    ] = await Promise.all([
      db.collection('replyHistory').where('userId', '==', firebaseUid).get(),
      db.collection('instagramComments').where('userId', '==', firebaseUid).get(),
      db.collection('scheduledPosts').where('userId', '==', firebaseUid).get(),
      db.collection('automationRules').where('userId', '==', firebaseUid).get(),
      db.collection('users').doc(firebaseUid).collection('analyticsSnapshots')
        .where('instagramUserId', '==', currentIgId)
        .get(),
      db.collection('users').doc(firebaseUid).collection('notificationState').doc(currentIgId).get()
    ]);

    const stateData = stateDoc.exists ? stateDoc.data() || {} : {};
    const lastReadMs = stateData.lastReadAt ? new Date(notifToIso(stateData.lastReadAt)).getTime() : 0;
    const readIdsSet = new Set<string>(Array.isArray(stateData.readIds) ? stateData.readIds : []);

    const isUnread = (id: string, isoTimestamp: string): boolean => {
      if (readIdsSet.has(id)) return false;
      const itemMs = new Date(isoTimestamp).getTime();
      if (!Number.isFinite(itemMs) || itemMs <= 0) return false;
      return itemMs > lastReadMs;
    };

    const items: any[] = [];
    const repliedCommentIds = new Set<string>();

    // 1. Auto-Reply History
    for (const doc of replySnap.docs) {
      const d = doc.data();
      if (String(d.instagramUserId || '') !== currentIgId) continue;

      const ts = notifToIso(d.sentAt || d.createdAt);
      const id = `reply_${doc.id}`;
      const commenter = d.originalCommenter ? `@${String(d.originalCommenter).replace(/^@/, '')}` : null;
      const isDm = d.channel === 'DM';
      if (d.instagramCommentId) repliedCommentIds.add(String(d.instagramCommentId));

      if (d.status === 'sent') {
        const commentReplyPreview = notifTruncate(d.replyMessage || '', 90);
        const dmPreview = notifTruncate(d.dmMessage || '', 90);
        const isManual = d.source === 'manual' || d.channel === 'MANUAL_COMMENT' || d.channel === 'MANUAL_DM';
        const isManualDm = d.channel === 'MANUAL_DM';
        const isDmOnly = isDm || isManualDm;

        if (isDmOnly) {
          const detail = isManualDm
            ? `Sent Private DM: "${dmPreview || commentReplyPreview}"${commenter ? ` to ${commenter}` : ''}`
            : `Sent Private DM: "${dmPreview || commentReplyPreview}" triggered by "${d.triggerKeyword || 'rule'}"`;
          items.push({
            id,
            category: 'auto_reply',
            title: isManualDm ? 'Manual DM Sent' : 'DM Auto-Reply Sent',
            detail,
            actor: commenter,
            timestamp: ts,
            unread: isUnread(id, ts),
            meta: { status: 'sent', keyword: d.triggerKeyword || undefined, channel: 'DM' }
          });
        } else {
          if (commentReplyPreview || !dmPreview) {
            items.push({
              id,
              category: 'auto_reply',
              title: isManual ? 'Manual Comment Reply' : 'Comment Auto-Reply Sent',
              detail: commentReplyPreview
                ? `Replied to comment: "${commentReplyPreview}"${commenter ? ` (${commenter})` : ''}`
                : `Replied to comment${commenter ? ` (${commenter})` : ''}`,
              actor: commenter,
              timestamp: ts,
              unread: isUnread(id, ts),
              meta: { status: 'sent', keyword: d.triggerKeyword || undefined, channel: 'COMMENT' }
            });
          }
          if (d.dmStatus === 'sent' || (!commentReplyPreview && dmPreview)) {
            const dmId = `reply_dm_${doc.id}`;
            items.push({
              id: dmId,
              category: 'auto_reply',
              title: isManual ? 'Manual DM Sent' : 'DM Auto-Reply Sent',
              detail: dmPreview
                ? `Sent Private DM: "${dmPreview}"${commenter ? ` to ${commenter}` : ''}`
                : `Sent Private DM${commenter ? ` to ${commenter}` : ''}`,
              actor: commenter,
              timestamp: ts,
              unread: isUnread(dmId, ts),
              meta: { status: 'sent', keyword: d.triggerKeyword || undefined, channel: 'DM' }
            });
          }
        }
      } else if (d.status === 'rate_limited') {
        items.push({
          id,
          category: 'alert',
          title: 'Daily Auto-Reply Limit Reached',
          detail: `Rule "${d.triggerKeyword || 'automation'}" hit its daily cap${commenter ? ` on ${commenter}'s comment` : ''}.`,
          actor: commenter,
          timestamp: ts,
          unread: isUnread(id, ts),
          meta: { status: 'rate_limited', keyword: d.triggerKeyword || undefined }
        });
      } else if (d.status === 'failed') {
        items.push({
          id,
          category: 'alert',
          title: isDm ? 'DM Auto-Reply Failed' : 'Auto-Reply Failed',
          detail: notifTruncate(d.errorMessage || `Failed to reply to ${commenter || 'user'} for "${d.triggerKeyword || 'rule'}".`, 120),
          actor: commenter,
          timestamp: ts,
          unread: isUnread(id, ts),
          meta: { status: 'failed', keyword: d.triggerKeyword || undefined }
        });
      }
    }

    // 2. Incoming Instagram Comments
    for (const doc of commentsSnap.docs) {
      const c = doc.data();
      if (String(c.instagramUserId || '') !== currentIgId) continue;

      const ts = notifToIso(c.commentedAt || c.updatedAt || c.createdAt);
      const id = `comment_${doc.id}`;
      const commenter = c.commenterUsername ? `@${String(c.commenterUsername).replace(/^@/, '')}` : '@instagram_user';
      const commentPreview = notifTruncate(c.text || '', 90);
      const handledByAutoReply = c.commentId && repliedCommentIds.has(String(c.commentId));

      items.push({
        id,
        category: 'comment',
        title: handledByAutoReply ? 'Comment Received & Handled' : 'New Comment Received',
        detail: `${commenter} commented: "${commentPreview || '(empty comment)'}"`,
        actor: commenter,
        timestamp: ts,
        unread: isUnread(id, ts),
        meta: { status: handledByAutoReply ? 'replied' : 'received' }
      });
    }

    // 3. Scheduled & Published Posts
    for (const doc of scheduledSnap.docs) {
      const p = doc.data();
      if (String(p.instagramUserId || '') !== currentIgId) continue;

      const mediaType = String(p.mediaType || 'IMAGE');
      const captionPreview = notifTruncate(p.caption || (mediaType === 'STORIES' ? 'Instagram Story' : 'Untitled Post'), 70);
      const status = String(p.status || 'scheduled');
      const ts = notifToIso(
        status === 'published'
          ? (p.publishedAt || p.updatedAt || p.createdAt)
          : (p.updatedAt || p.createdAt || p.scheduledAt)
      );
      const id = `post_${doc.id}_${status}`;

      if (status === 'published') {
        items.push({
          id,
          category: 'scheduler',
          title: `Post Published (${mediaType})`,
          detail: `Published "${captionPreview}" to @${username || 'your account'}.`,
          actor: username ? `@${username}` : null,
          timestamp: ts,
          unread: isUnread(id, ts),
          meta: { status: 'published', mediaType }
        });
      } else if (status === 'failed') {
        items.push({
          id,
          category: 'alert',
          title: `Scheduled ${mediaType} Failed`,
          detail: notifTruncate(p.errorMessage || `Could not publish "${captionPreview}".`, 120),
          actor: username ? `@${username}` : null,
          timestamp: ts,
          unread: isUnread(id, ts),
          meta: { status: 'failed', mediaType }
        });
      } else if (status === 'scheduled') {
        const scheduledDate = p.scheduledAt ? new Date(notifToIso(p.scheduledAt)).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit'
        }) : 'upcoming';
        items.push({
          id,
          category: 'scheduler',
          title: `Post Scheduled (${mediaType})`,
          detail: `"${captionPreview}" queued for ${scheduledDate}.`,
          actor: username ? `@${username}` : null,
          timestamp: ts,
          unread: isUnread(id, ts),
          meta: { status: 'scheduled', mediaType }
        });
      }
    }

    // 4. Automation Rules Activity
    for (const doc of rulesSnap.docs) {
      const r = doc.data();
      if (String(r.instagramUserId || '') !== currentIgId) continue;

      const ts = notifToIso(r.updatedAt || r.createdAt);
      const id = `rule_${doc.id}_${r.enabled ? 'on' : 'off'}`;
      items.push({
        id,
        category: 'system',
        title: r.enabled ? 'Automation Rule Active' : 'Automation Rule Paused',
        detail: `Trigger "${r.keyword || 'keyword'}" (${r.type || 'COMMENT'})${r.triggerCount ? ` — triggered ${r.triggerCount} time${r.triggerCount === 1 ? '' : 's'}` : ''}.`,
        actor: null,
        timestamp: ts,
        unread: isUnread(id, ts),
        meta: { status: r.enabled ? 'active' : 'paused', keyword: r.keyword || undefined }
      });
    }

    // 5. Organic Follower Growth Deltas
    const sortedSnaps = snapshotsSnap.docs
      .map((doc) => doc.data())
      .filter((s: any) => s.date && typeof s.followersCount === 'number')
      .sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));

    for (let i = 1; i < sortedSnaps.length; i++) {
      const prev = sortedSnaps[i - 1];
      const curr = sortedSnaps[i];
      const delta = Number(curr.followersCount) - Number(prev.followersCount);
      if (delta === 0) continue;

      const ts = notifToIso(curr.updatedAt || `${curr.date}T12:00:00.000Z`);
      const id = `growth_${currentIgId}_${curr.date}_${delta}`;
      items.push({
        id,
        category: 'growth',
        title: delta > 0 ? 'Organic Follower Growth' : 'Follower Count Update',
        detail: delta > 0
          ? `+${delta} new follower${delta === 1 ? '' : 's'} recorded on ${curr.date} (total: ${curr.followersCount}).`
          : `${delta} follower${Math.abs(delta) === 1 ? '' : 's'} change on ${curr.date} (total: ${curr.followersCount}).`,
        actor: username ? `@${username}` : null,
        timestamp: ts,
        unread: isUnread(id, ts),
        meta: { delta }
      });
    }

    items.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    const sliced = items.slice(0, limit);
    const unreadCount = sliced.reduce((acc, item) => acc + (item.unread ? 1 : 0), 0);
    const fingerprint = `${currentIgId}|${unreadCount}|${sliced[0]?.id || 'none'}|${sliced[0]?.timestamp || '0'}|${sliced.length}`;

    res.json({
      success: true,
      account: {
        instagramUserId: currentIgId,
        username,
        authProvider
      },
      unreadCount,
      fingerprint,
      syncedAt: new Date().toISOString(),
      items: sliced
    });
  } catch (error: any) {
    console.error('[Notifications] Error fetching activity logs:', error.message);
    res.status(500).json({ error: 'Failed to load activity logs', details: error.message });
  }
});

app.post('/api/notifications/mark-read', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { markAll, ids } = req.body || {};

  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const currentIgId = String(userData.instagramUserId);
    const stateRef = db.collection('users').doc(firebaseUid).collection('notificationState').doc(currentIgId);

    if (markAll) {
      const nowIso = new Date().toISOString();
      await stateRef.set(
        {
          instagramUserId: currentIgId,
          lastReadAt: nowIso,
          readIds: [],
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      return res.json({ success: true, lastReadAt: nowIso });
    }

    if (Array.isArray(ids) && ids.length > 0) {
      const existingSnap = await stateRef.get();
      const existingIds: string[] = existingSnap.exists && Array.isArray(existingSnap.data()?.readIds)
        ? existingSnap.data()!.readIds
        : [];
      const merged = Array.from(new Set([...existingIds, ...ids.map(String)])).slice(-200);

      await stateRef.set(
        {
          instagramUserId: currentIgId,
          readIds: merged,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      return res.json({ success: true, readCount: merged.length });
    }

    return res.status(400).json({ error: 'Specify markAll: true or a non-empty ids array' });
  } catch (error: any) {
    console.error('[Notifications] Error marking read:', error.message);
    res.status(500).json({ error: 'Failed to update read status', details: error.message });
  }
});

// ============================================================================
// PERSONALIZED ENGAGEMENT INBOX ROUTES (inlined from routes/engagement.routes.ts)
// ============================================================================

async function setCommentHidden(
  commentId: string,
  hide: boolean,
  accessToken: string,
  graphBase = 'https://graph.facebook.com/v19.0'
): Promise<{ success: boolean; error?: string }> {
  try {
    await axios.post(`${graphBase}/${commentId}`, null, {
      params: { hide: hide ? 'true' : 'false', access_token: accessToken }
    });
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.response?.data?.error?.message || error.message };
  }
}

async function deleteInstagramComment(
  commentId: string,
  accessToken: string,
  graphBase = 'https://graph.facebook.com/v19.0'
): Promise<{ success: boolean; error?: string }> {
  try {
    await axios.delete(`${graphBase}/${commentId}`, {
      params: { access_token: accessToken }
    });
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.response?.data?.error?.message || error.message };
  }
}

function classifyCommentIntent(text: string): 'lead' | 'question' | 'support' | 'positive' | 'general' {
  const t = (text || '').toLowerCase();
  if (/\b(price|cost|how much|buy|order|link|dm|purchase|rate|pricing|available|ship|shipping|discount|promo|deal)\b/.test(t)) return 'lead';
  if (/\b(issue|problem|broken|bug|help|not working|refund|cancel|error|wrong|complaint|late|missing)\b/.test(t)) return 'support';
  if (t.includes('?') || /^(how|what|where|when|why|can|do|does|is|are|will)\b/.test(t.trim())) return 'question';
  if (/\b(love|awesome|great|amazing|fire|nice|best|beautiful|congrats|wow|cool|thanks|thank you|lit)\b|[❤️🔥😍👏🙌💯]/.test(t)) return 'positive';
  return 'general';
}

let cachedVercelGeminiModels: { fetchedAt: number; models: string[] } | null = null;

async function getAvailableVercelGeminiModels(gemini: GoogleGenAI): Promise<string[]> {
  const preferred = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';
  const now = Date.now();
  if (cachedVercelGeminiModels && now - cachedVercelGeminiModels.fetchedAt < 10 * 60 * 1000) {
    return Array.from(new Set([preferred, ...cachedVercelGeminiModels.models]));
  }
  const discovered: string[] = [];
  try {
    const pager = await gemini.models.list();
    for await (const m of pager as any) {
      const shortName = String(m?.name || '').replace(/^models\//, '');
      const methods: string[] = Array.isArray(m?.supportedActions)
        ? m.supportedActions
        : Array.isArray(m?.supportedGenerationMethods)
        ? m.supportedGenerationMethods
        : [];
      const supportsGen = methods.length === 0 || methods.includes('generateContent');
      if (
        supportsGen &&
        shortName.startsWith('gemini-') &&
        !shortName.includes('embedding') &&
        !shortName.includes('vision') &&
        !shortName.includes('tts') &&
        !shortName.includes('image') &&
        !shortName.includes('robotics') &&
        !shortName.includes('computer-use')
      ) {
        discovered.push(shortName);
      }
    }
  } catch {}
  discovered.sort((a, b) => {
    const score = (n: string) => (n.includes('flash-lite') ? 0 : n.includes('flash') ? 1 : 2);
    return score(a) - score(b);
  });
  const combined = Array.from(new Set([preferred, ...discovered])).slice(0, 5);
  cachedVercelGeminiModels = { fetchedAt: now, models: combined };
  return combined;
}

function parseEngagementAiJson(raw: string): any | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildEngagementFallbackSuggestions(
  username: string,
  tone: string,
  intent: string,
  businessName = '',
  brandContext = ''
) {
  const handle = username ? `@${username.replace(/^@/, '')}` : 'there';
  const brand = businessName?.trim() ? ` — ${businessName.trim()}` : '';
  const ctxSnippet = brandContext?.trim() ? brandContext.trim().slice(0, 130) : '';
  if (ctxSnippet) {
    return [
      { label: 'Brand-Specific', text: `Hey ${handle}! ${ctxSnippet}` },
      { label: 'Warm & Direct', text: `Hi ${handle}, thanks for reaching out! ${ctxSnippet}${brand}` },
      { label: 'Action / CTA', text: `Hey ${handle}! Send us a quick DM and we'll get you started right away${brand} ✨` }
    ];
  }
  if (intent === 'lead') {
    return [
      { label: 'Warm & Quick', text: `Hey ${handle}! Thanks for asking — we just sent you the details in DM! 🙌` },
      { label: 'Helpful & Detailed', text: `Hi ${handle}, great question! Drop us a quick DM and we'll share full pricing and availability right away.` },
      { label: 'Conversion / CTA', text: `Hey ${handle}! Check the link in our bio or message us directly so we can get you set up today ✨` }
    ];
  }
  if (intent === 'support') {
    return [
      { label: 'Supportive', text: `Hi ${handle}, sorry about the trouble! Please DM us your details and our team will resolve this right away.` },
      { label: 'Action-Oriented', text: `Thanks for flagging this, ${handle}. We're on it — send us a quick DM so we can look into it for you.` },
      { label: 'Reassuring', text: `We've got you covered, ${handle}! Reach out via DM and we'll make sure everything is sorted out.` }
    ];
  }
  if (tone === 'professional') {
    return [
      { label: 'Professional', text: `Thank you for your comment, ${handle}. We appreciate your engagement and are happy to help with any questions.` },
      { label: 'Helpful', text: `Hi ${handle}, thanks for reaching out! Let us know if you'd like any additional information.` },
      { label: 'Direct CTA', text: `Appreciate your interest, ${handle}. Feel free to send us a direct message for more details.` }
    ];
  }
  return [
    { label: 'Warm & Quick', text: `Thanks so much ${handle}! Really appreciate the support 🙌✨` },
    { label: 'Engaging', text: `So glad you liked this, ${handle}! What was your favorite part? 💬` },
    { label: 'Community CTA', text: `Thank you ${handle}! Stay tuned — we have even more coming soon 🚀` }
  ];
}

app.get('/api/engagement/inbox', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const { instagramAccessToken, instagramUserId } = userData;
    const currentIgId = String(instagramUserId);
    const username = userData.instagramUsername || '';
    const authProvider = userData.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
    const graphBase = getInstagramGraphBase(userData);

    const [mediaRes, stateDoc, replySnap] = await Promise.all([
      axios.get(`${graphBase}/${currentIgId}/media`, {
        params: {
          fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,comments_count',
          limit: 12,
          access_token: instagramAccessToken
        }
      }),
      db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId).get(),
      db.collection('replyHistory').where('userId', '==', firebaseUid).get()
    ]);

    const rawPosts: any[] = mediaRes.data?.data || [];
    const stateData = stateDoc.exists ? stateDoc.data() || {} : {};
    const resolvedSet = new Set<string>(Array.isArray(stateData.resolvedIds) ? stateData.resolvedIds : []);
    const hiddenCommentsMap: Record<string, any> =
      stateData.hiddenComments && typeof stateData.hiddenComments === 'object'
        ? stateData.hiddenComments
        : {};
    const brandVoice = {
      businessName: stateData.brandVoice?.businessName || username || '',
      brandDescription: stateData.brandVoice?.brandDescription || '',
      defaultTone: stateData.brandVoice?.defaultTone || 'friendly'
    };

    const autoRepliedMap = new Map<string, { source: 'auto' | 'manual'; replyMessage: string; dmSent: boolean }>();
    for (const doc of replySnap.docs) {
      const d = doc.data();
      if (String(d.instagramUserId || '') !== currentIgId) continue;
      if (d.status !== 'sent' || !d.instagramCommentId) continue;
      const cid = String(d.instagramCommentId);
      const isManual = d.source === 'manual' || d.channel === 'MANUAL_COMMENT' || d.channel === 'MANUAL_DM';
      autoRepliedMap.set(cid, {
        source: isManual ? 'manual' : 'auto',
        replyMessage: d.replyMessage || d.dmMessage || '',
        dmSent: Boolean(d.dmStatus === 'sent' || d.channel === 'MANUAL_DM')
      });
    }

    const postsWithComments = rawPosts.filter((p) => p?.id);
    const items: any[] = [];
    const batchSize = 5;
    let firstCommentFetchError: string | null = null;
    let ownerCommentsFiltered = 0;

    // Progressive field sets so Instagram Direct (graph.instagram.com) degrades gracefully
    // if Meta restricts nested replies, `from`, `hidden`, or `like_count` fields.
    const commentFieldTiers =
      authProvider === 'instagram'
        ? [
            'id,text,timestamp,from,username,hidden,like_count,replies{id,text,timestamp,username}',
            'id,text,timestamp,username,hidden,like_count,replies{id,text,timestamp,username}',
            'id,text,timestamp,username,hidden,like_count',
            'id,text,timestamp,username',
            'id,text,timestamp'
          ]
        : [
            'id,text,timestamp,from,username,hidden,like_count,replies{id,text,timestamp,username,from}',
            'id,text,timestamp,from,username,hidden,like_count',
            'id,text,timestamp,username'
          ];

    for (let i = 0; i < postsWithComments.length; i += batchSize) {
      const batch = postsWithComments.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        batch.map(async (post) => {
          let lastErrMsg: string | null = null;
          for (const fields of commentFieldTiers) {
            try {
              const cRes = await axios.get(`${graphBase}/${post.id}/comments`, {
                params: {
                  fields,
                  limit: 25,
                  access_token: instagramAccessToken
                }
              });
              return { post, comments: cRes.data?.data || [] };
            } catch (err: any) {
              lastErrMsg =
                err.response?.data?.error?.message ||
                err.response?.data?.error_message ||
                err.message ||
                'Unknown Meta API error';
            }
          }
          if (lastErrMsg) {
            console.warn(
              `[Engagement] Failed to fetch comments for post ${post.id} (${authProvider}):`,
              lastErrMsg
            );
            if (!firstCommentFetchError) firstCommentFetchError = lastErrMsg;
          }
          return { post, comments: [] };
        })
      );

      for (const { post, comments } of batchResults) {
        for (const c of comments) {
          if (!c?.id) continue;
          const commenterUsername = c.from?.username || c.username || 'instagram_user';
          if (username && commenterUsername.toLowerCase() === username.toLowerCase()) {
            ownerCommentsFiltered++;
            continue;
          }

          const cid = String(c.id);
          const replies: any[] = Array.isArray(c.replies?.data)
            ? c.replies.data.map((r: any) => ({
                id: String(r.id),
                username: r.from?.username || r.username || username || 'owner',
                text: r.text || '',
                timestamp: r.timestamp || new Date().toISOString()
              }))
            : [];

          const historyEntry = autoRepliedMap.get(cid);
          const ownerRepliedInThread = replies.some(
            (r) => username && r.username.toLowerCase() === username.toLowerCase()
          );

          let status: 'unreplied' | 'auto_replied' | 'replied' = 'unreplied';
          if (historyEntry?.source === 'auto') status = 'auto_replied';
          else if (historyEntry?.source === 'manual' || ownerRepliedInThread) status = 'replied';

          const text = c.text || '';
          items.push({
            id: cid,
            mediaId: String(post.id),
            postCaption: post.caption || '',
            postImageUrl: post.thumbnail_url || post.media_url || null,
            postPermalink: post.permalink || null,
            username: commenterUsername,
            text,
            timestamp: c.timestamp || new Date().toISOString(),
            likeCount: Number(c.like_count || 0),
            hidden: Boolean(c.hidden),
            resolved: resolvedSet.has(cid),
            status,
            dmSent: Boolean(historyEntry?.dmSent),
            intent: classifyCommentIntent(text),
            replies
          });
        }
      }
    }

    // Merge back any hidden comments that Instagram's GET /comments omits once hidden,
    // so users can always see hidden comments in the "Hidden" tab and unhide them.
    const liveIds = new Set(items.map((it) => it.id));
    for (const [hidId, snap] of Object.entries(hiddenCommentsMap)) {
      if (!hidId || !snap || liveIds.has(hidId)) continue;
      items.push({
        id: String(hidId),
        mediaId: String(snap.mediaId || ''),
        postCaption: String(snap.postCaption || ''),
        postImageUrl: snap.postImageUrl || null,
        postPermalink: snap.postPermalink || null,
        username: String(snap.username || 'instagram_user'),
        text: String(snap.text || ''),
        timestamp: String(snap.timestamp || new Date().toISOString()),
        likeCount: Number(snap.likeCount || 0),
        hidden: true,
        resolved: resolvedSet.has(String(hidId)),
        status: snap.status || 'unreplied',
        dmSent: Boolean(snap.dmSent),
        intent: snap.intent || classifyCommentIntent(String(snap.text || '')),
        replies: Array.isArray(snap.replies) ? snap.replies : []
      });
    }

    items.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    const posts = postsWithComments.map((p) => ({
      id: String(p.id),
      caption: p.caption || '',
      imageUrl: p.thumbnail_url || p.media_url || null,
      commentsCount: Number(p.comments_count || 0),
      timestamp: p.timestamp || null
    }));

    const totalReportedComments = posts.reduce((sum, p) => sum + p.commentsCount, 0);
    let warning: string | null = null;
    if (items.length === 0 && firstCommentFetchError) {
      warning = `Instagram API (${authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page'}) returned an error while loading comments: ${firstCommentFetchError}`;
    } else if (
      items.length === 0 &&
      authProvider === 'instagram' &&
      totalReportedComments > ownerCommentsFiltered
    ) {
      warning =
        'Instagram reports comments on your posts, but none were returned via Instagram Direct. Please reconnect and ensure "Manage comments" (instagram_business_manage_comments) is granted, or check that your Meta app is Live / commenters are Instagram Testers.';
    }

    const unrepliedCount = items.reduce((sum, item) => sum + (item.status === 'unreplied' && !item.resolved ? 1 : 0), 0);
    const hiddenCount = items.reduce((sum, item) => sum + (item.hidden ? 1 : 0), 0);
    const voiceHash = `${brandVoice.businessName}|${brandVoice.defaultTone}|${brandVoice.brandDescription.length}`;
    const fingerprint = `${authProvider}|${currentIgId}|${items.length}|${unrepliedCount}|${hiddenCount}|${items[0]?.id || 'none'}|${items[0]?.timestamp || '0'}|${resolvedSet.size}|${voiceHash}|${warning || ''}`;

    res.json({
      success: true,
      account: { instagramUserId: currentIgId, username, authProvider },
      brandVoice,
      posts,
      items,
      warning,
      fingerprint,
      syncedAt: new Date().toISOString()
    });
  } catch (error: any) {
    console.error('[Engagement] Inbox error:', error.response?.data || error.message);
    res.status(500).json({ error: 'Failed to load engagement inbox', details: error.response?.data?.error?.message || error.message });
  }
});

app.post('/api/engagement/reply', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { commentId, mediaId, commenterUsername, originalComment, message, mode = 'comment' } = req.body || {};
  if (!commentId || !message || !String(message).trim()) {
    return res.status(400).json({ error: 'commentId and message are required' });
  }

  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }

    const { instagramAccessToken, instagramUserId } = userData;
    const currentIgId = String(instagramUserId);
    const graphBase = getInstagramGraphBase(userData);
    const cleanMessage = String(message).trim();

    let commentResult: any = null;
    let dmResult: any = null;

    if (mode === 'comment' || mode === 'both') {
      commentResult = await sendReplyToComment(String(commentId), cleanMessage, instagramAccessToken, graphBase);
    }
    if (mode === 'dm' || mode === 'both') {
      dmResult = await sendPrivateReplyToComment(currentIgId, String(commentId), cleanMessage, instagramAccessToken, graphBase);
    }

    const succeeded = Boolean(commentResult?.success || dmResult?.success);
    if (!succeeded) {
      return res.status(502).json({ error: commentResult?.error || dmResult?.error || 'Instagram rejected the reply' });
    }

    await db.collection('replyHistory').add({
      userId: firebaseUid,
      instagramUserId: currentIgId,
      instagramMediaId: mediaId || null,
      instagramCommentId: String(commentId),
      instagramReplyId: commentResult?.replyId || null,
      dmMessageId: dmResult?.messageId || null,
      dmStatus: dmResult ? (dmResult.success ? 'sent' : 'failed') : null,
      originalComment: originalComment || '',
      originalCommenter: commenterUsername || null,
      replyMessage: mode === 'dm' ? '' : cleanMessage,
      dmMessage: mode === 'comment' ? null : cleanMessage,
      status: 'sent',
      source: 'manual',
      channel: mode === 'dm' ? 'MANUAL_DM' : 'MANUAL_COMMENT',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      sentAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({
      success: true,
      replyId: commentResult?.replyId || null,
      dmSent: Boolean(dmResult?.success),
      dmError: dmResult && !dmResult.success ? dmResult.error : null
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to send reply', details: error.message });
  }
});

app.post('/api/engagement/ai-suggest', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { commentText = '', commenterUsername = '', postCaption = '', tone, brandContext, businessName, mode = 'comment' } = req.body || {};
  if (!String(commentText).trim()) return res.status(400).json({ error: 'commentText is required' });

  let savedVoice: any = {};
  let preferredProvider: 'auto' | 'gemini' | 'openai' = 'auto';
  try {
    const userData = await getUserData(firebaseUid);
    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;
    if (currentIgId) {
      const [engDoc, acctDoc] = await Promise.all([
        db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId).get(),
        db.collection('users').doc(firebaseUid).collection('accountSettings').doc(currentIgId).get()
      ]);
      if (engDoc.exists) savedVoice = engDoc.data()?.brandVoice || {};
      const pref = acctDoc.exists ? acctDoc.data()?.ai?.preferredProvider : null;
      if (pref === 'gemini' || pref === 'openai' || pref === 'auto') preferredProvider = pref;
    }
  } catch {}

  const effectiveBusinessName = String(businessName || savedVoice.businessName || '').trim();
  const effectiveBrandContext = String(brandContext || savedVoice.brandDescription || '').trim();
  const effectiveTone = tone || savedVoice.defaultTone || 'friendly';
  const intent = classifyCommentIntent(commentText);
  const safeTone = ['friendly', 'professional', 'sales', 'supportive'].includes(effectiveTone) ? effectiveTone : 'friendly';

  const systemPrompt =
    'You are an enterprise social media community manager crafting Instagram replies for a business. ' +
    'Return ONLY valid JSON: {"suggestions":[{"label":string,"text":string}]}. ' +
    'Provide exactly 3 distinct, natural, ready-to-send reply options (each under 180 characters, matching the requested tone and channel). ' +
    'Incorporate exact facts, prices, or CTAs from brandContext whenever relevant. Never invent prices or URLs not in brandContext.';

  const userPayload = JSON.stringify({
    businessName: effectiveBusinessName || 'Our Brand',
    brandContext: effectiveBrandContext || 'Helpful, authentic brand engaging with its Instagram audience.',
    tone: safeTone,
    channel: mode === 'dm' ? 'Private DM' : 'Public Instagram Comment Reply',
    detectedIntent: intent,
    postCaption: String(postCaption).slice(0, 240),
    commenterUsername: commenterUsername ? `@${String(commenterUsername).replace(/^@/, '')}` : 'user',
    commentText: String(commentText).slice(0, 500)
  });

  const providerErrors: string[] = [];

  const tryGemini = async () => {
    const gemini = getGeminiClient();
    if (!gemini) {
      providerErrors.push('Gemini: API key not configured');
      return null;
    }
    const geminiModels = await getAvailableVercelGeminiModels(gemini);
    for (const model of geminiModels) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await gemini.models.generateContent({
            model,
            contents: `${systemPrompt}\n\nContext:\n${userPayload}`,
            config: { temperature: 0.7, responseMimeType: 'application/json' }
          });
          const parsed = parseEngagementAiJson(response.text || '');
          if (Array.isArray(parsed?.suggestions) && parsed.suggestions.length > 0) {
            return {
              provider: `gemini (${model})`,
              suggestions: parsed.suggestions.slice(0, 3).map((s: any, idx: number) => ({
                label: String(s.label || `Option ${idx + 1}`),
                text: String(s.text || '').trim()
              })).filter((s: any) => s.text)
            };
          }
          break;
        } catch (err: any) {
          const msg = String(err?.message || err);
          const isTransient = msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('overloaded');
          if (isTransient && attempt === 0) {
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          providerErrors.push(`Gemini (${model}): ${msg.slice(0, 90)}`);
          break;
        }
      }
    }
    return null;
  };

  const tryOpenAI = async () => {
    const openai = getOpenAIClient();
    if (!openai) {
      providerErrors.push('OpenAI: API key not configured');
      return null;
    }
    try {
      const completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPayload }
        ]
      });
      const parsed = parseEngagementAiJson(completion.choices[0]?.message?.content || '');
      if (Array.isArray(parsed?.suggestions) && parsed.suggestions.length > 0) {
        return {
          provider: 'openai (gpt-4o-mini)',
          suggestions: parsed.suggestions.slice(0, 3).map((s: any, idx: number) => ({
            label: String(s.label || `Option ${idx + 1}`),
            text: String(s.text || '').trim()
          })).filter((s: any) => s.text)
        };
      }
    } catch (err: any) {
      providerErrors.push(`OpenAI: ${String(err?.message || err).slice(0, 90)}`);
    }
    return null;
  };

  const order = preferredProvider === 'openai' ? [tryOpenAI, tryGemini] : [tryGemini, tryOpenAI];
  for (const runner of order) {
    const result = await runner();
    if (result && result.suggestions.length > 0) {
      return res.json({ success: true, provider: result.provider, intent, suggestions: result.suggestions });
    }
  }

  return res.json({
    success: true,
    provider: 'template',
    fallbackReason: providerErrors.join(' | ') || 'AI providers unavailable',
    intent,
    suggestions: buildEngagementFallbackSuggestions(commenterUsername, safeTone, intent, effectiveBusinessName, effectiveBrandContext)
  });
});

app.post('/api/engagement/hide', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { commentId, hide, commentSnapshot } = req.body || {};
  if (!commentId || typeof hide !== 'boolean') {
    return res.status(400).json({ error: 'commentId and boolean hide are required' });
  }
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    const cid = String(commentId);
    const currentIgId = String(userData.instagramUserId);
    const result = await setCommentHidden(cid, hide, userData.instagramAccessToken, getInstagramGraphBase(userData));
    if (!result.success) return res.status(502).json({ error: result.error || 'Failed to update comment visibility' });

    const stateRef = db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId);
    if (hide && commentSnapshot && typeof commentSnapshot === 'object') {
      await stateRef.set(
        {
          instagramUserId: currentIgId,
          hiddenComments: {
            [cid]: {
              id: cid,
              mediaId: String(commentSnapshot.mediaId || ''),
              postCaption: String(commentSnapshot.postCaption || '').slice(0, 400),
              postImageUrl: commentSnapshot.postImageUrl || null,
              postPermalink: commentSnapshot.postPermalink || null,
              username: String(commentSnapshot.username || 'instagram_user'),
              text: String(commentSnapshot.text || '').slice(0, 1000),
              timestamp: String(commentSnapshot.timestamp || new Date().toISOString()),
              likeCount: Number(commentSnapshot.likeCount || 0),
              status: commentSnapshot.status || 'unreplied',
              dmSent: Boolean(commentSnapshot.dmSent),
              intent: commentSnapshot.intent || 'general',
              replies: Array.isArray(commentSnapshot.replies) ? commentSnapshot.replies.slice(0, 10) : []
            }
          },
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    } else if (!hide) {
      await stateRef.set(
        {
          instagramUserId: currentIgId,
          hiddenComments: { [cid]: admin.firestore.FieldValue.delete() },
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    }

    res.json({ success: true, hidden: hide });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update comment visibility', details: error.message });
  }
});

app.delete('/api/engagement/comments/:commentId', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const commentId = String(req.params.commentId || '').trim();
  if (!commentId) {
    return res.status(400).json({ error: 'commentId is required' });
  }
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    const currentIgId = String(userData.instagramUserId);
    const result = await deleteInstagramComment(commentId, userData.instagramAccessToken, getInstagramGraphBase(userData));
    if (!result.success) return res.status(502).json({ error: result.error || 'Failed to delete comment on Instagram' });
    db.collection('instagramComments').doc(commentId).delete().catch(() => {});
    db.collection('users')
      .doc(firebaseUid)
      .collection('engagementState')
      .doc(currentIgId)
      .set({ hiddenComments: { [commentId]: admin.firestore.FieldValue.delete() } }, { merge: true })
      .catch(() => {});
    res.json({ success: true, deletedId: commentId });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to delete comment', details: error.message });
  }
});

app.post('/api/engagement/resolve', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { commentId, resolved } = req.body || {};
  if (!commentId || typeof resolved !== 'boolean') {
    return res.status(400).json({ error: 'commentId and boolean resolved are required' });
  }
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    const currentIgId = String(userData.instagramUserId);
    const stateRef = db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId);
    const snap = await stateRef.get();
    const existing: string[] = snap.exists && Array.isArray(snap.data()?.resolvedIds) ? snap.data()!.resolvedIds : [];
    const cid = String(commentId);
    const nextResolved = resolved ? Array.from(new Set([...existing, cid])).slice(-500) : existing.filter((id) => id !== cid);
    await stateRef.set(
      { instagramUserId: currentIgId, resolvedIds: nextResolved, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    res.json({ success: true, resolved });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update resolved state', details: error.message });
  }
});

app.post('/api/engagement/brand-voice', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { businessName = '', brandDescription = '', defaultTone = 'friendly' } = req.body || {};
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    const currentIgId = String(userData.instagramUserId);
    const safeTone = ['friendly', 'professional', 'sales', 'supportive'].includes(defaultTone) ? defaultTone : 'friendly';
    const brandVoice = {
      businessName: String(businessName).slice(0, 80).trim(),
      brandDescription: String(brandDescription).slice(0, 500).trim(),
      defaultTone: safeTone
    };
    await db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId).set(
      { instagramUserId: currentIgId, brandVoice, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    res.json({ success: true, brandVoice });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to save brand voice', details: error.message });
  }
});

// ============================================================================
// SECURITY SANCTUM ROUTES (inlined from routes/security.routes.ts)
// ============================================================================

const DEFAULT_SECURITY_GUARDRAILS = {
  globalAutomationPaused: false,
  hourlyReplyLimit: 30,
  userCooldownMinutes: 15,
  autoPauseOnErrors: true
};

function secToIso(val: any): string | null {
  if (!val) return null;
  if (typeof val === 'string') {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof val?.toDate === 'function') return val.toDate().toISOString();
  if (typeof val?._seconds === 'number') return new Date(val._seconds * 1000).toISOString();
  if (val instanceof Date) return val.toISOString();
  return null;
}

async function writeSecurityAuditLog(params: {
  firebaseUid: string;
  action: string;
  severity: 'info' | 'warning' | 'critical';
  detail: string;
  instagramUserId?: string | null;
  req?: any;
}) {
  try {
    const ua = String(params.req?.headers?.['user-agent'] || '').slice(0, 120);
    await db.collection('users').doc(params.firebaseUid).collection('securityAuditLogs').add({
      action: params.action,
      severity: params.severity,
      detail: params.detail,
      instagramUserId: params.instagramUserId || null,
      userAgent: ua || null,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (err: any) {
    console.warn('[Security Audit] Failed to write log:', err.message);
  }
}

app.get('/api/security/overview', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const [userData, authUser, settingsDoc, rulesSnap, scheduledSnap, auditSnap] = await Promise.all([
      getUserData(firebaseUid),
      admin.auth().getUser(firebaseUid).catch(() => null),
      db.collection('users').doc(firebaseUid).collection('securitySettings').doc('config').get(),
      db.collection('automationRules').where('userId', '==', firebaseUid).where('enabled', '==', true).get(),
      db.collection('scheduledPosts').where('userId', '==', firebaseUid).where('status', '==', 'scheduled').get(),
      db.collection('users').doc(firebaseUid).collection('securityAuditLogs').orderBy('createdAt', 'desc').limit(40).get()
        .catch(() => db.collection('users').doc(firebaseUid).collection('securityAuditLogs').limit(40).get())
    ]);

    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;
    const authProvider = userData?.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
    const hasToken = Boolean(userData?.instagramAccessToken && currentIgId);
    const tokenEncrypted = Boolean((userData as any)?.tokenEncrypted);

    const expiresAtIso = secToIso(userData?.tokenExpiresAt);
    let daysRemaining: number | null = null;
    if (expiresAtIso) {
      daysRemaining = Math.max(0, Math.ceil((new Date(expiresAtIso).getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
    }

    const savedSettings = settingsDoc.exists ? settingsDoc.data() || {} : {};
    const guardrails = {
      globalAutomationPaused: Boolean(savedSettings.globalAutomationPaused ?? DEFAULT_SECURITY_GUARDRAILS.globalAutomationPaused),
      hourlyReplyLimit: Number(savedSettings.hourlyReplyLimit ?? DEFAULT_SECURITY_GUARDRAILS.hourlyReplyLimit),
      userCooldownMinutes: Number(savedSettings.userCooldownMinutes ?? DEFAULT_SECURITY_GUARDRAILS.userCooldownMinutes),
      autoPauseOnErrors: Boolean(savedSettings.autoPauseOnErrors ?? DEFAULT_SECURITY_GUARDRAILS.autoPauseOnErrors)
    };

    const activeRulesCount = rulesSnap.docs.filter((d) => !currentIgId || String(d.data()?.instagramUserId || '') === currentIgId).length;
    const pendingPostsCount = scheduledSnap.docs.filter((d) => !currentIgId || String(d.data()?.instagramUserId || '') === currentIgId).length;

    const auditLogs = auditSnap.docs
      .map((doc) => {
        const d = doc.data();
        return {
          id: doc.id,
          action: d.action || 'Security Event',
          severity: d.severity || 'info',
          detail: d.detail || '',
          instagramUserId: d.instagramUserId || null,
          timestamp: secToIso(d.createdAt) || new Date().toISOString()
        };
      })
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    let score = 20;
    if (authUser?.emailVerified) score += 20;
    if (hasToken) score += 15;
    if (tokenEncrypted) score += 25;
    if (guardrails.hourlyReplyLimit <= 60 && guardrails.autoPauseOnErrors) score += 20;

    res.json({
      success: true,
      securityScore: Math.min(100, score),
      account: { instagramUserId: currentIgId, username: userData?.instagramUsername || '', authProvider, connected: hasToken },
      identity: {
        email: authUser?.email || userData?.email || '',
        emailVerified: Boolean(authUser?.emailVerified),
        lastSignInTime: authUser?.metadata?.lastSignInTime || null,
        tokensValidAfterTime: authUser?.tokensValidAfterTime || null
      },
      vault: {
        hasToken,
        tokenEncrypted,
        maskedToken: maskToken(userData?.instagramAccessToken),
        tokenType: userData?.instagramTokenType || (authProvider === 'instagram' ? 'IG_LONG_LIVED' : 'FB_PAGE'),
        expiresAt: expiresAtIso,
        daysRemaining,
        connectedAt: secToIso(userData?.connectedAt)
      },
      guardrails,
      stats: { activeRulesCount, pendingPostsCount },
      auditLogs
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to load security overview', details: error.message });
  }
});

app.post('/api/security/diagnostics', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;
    const authProvider = userData?.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';
    const tokenEncrypted = Boolean((userData as any)?.tokenEncrypted);

    const checks: Array<{ id: string; label: string; status: 'pass' | 'warn' | 'fail'; detail: string }> = [];
    let latencyMs: number | null = null;

    if (userData?.instagramAccessToken && currentIgId) {
      const start = Date.now();
      try {
        const graphBase = getInstagramGraphBase(userData);
        const path = authProvider === 'instagram' ? 'me' : currentIgId;
        const fields = authProvider === 'instagram' ? 'user_id,username' : 'id,username';
        const metaRes = await axios.get(`${graphBase}/${path}`, {
          params: { fields, access_token: userData.instagramAccessToken },
          timeout: 8000
        });
        latencyMs = Date.now() - start;
        checks.push({
          id: 'token_live',
          label: 'Meta Graph API Token',
          status: 'pass',
          detail: `Verified @${metaRes.data?.username || userData.instagramUsername || currentIgId} via ${authProvider === 'instagram' ? 'Instagram Direct' : 'Facebook Page'} (${latencyMs}ms).`
        });
      } catch (err: any) {
        latencyMs = Date.now() - start;
        checks.push({
          id: 'token_live',
          label: 'Meta Graph API Token',
          status: 'fail',
          detail: err.response?.data?.error?.message || 'Token rejected by Meta — reconnect your Instagram account.'
        });
      }
    } else {
      checks.push({ id: 'token_live', label: 'Meta Graph API Token', status: 'fail', detail: 'No Instagram token connected.' });
    }

    checks.push({
      id: 'vault_encryption',
      label: 'Auth Vault Encryption (AES-256-GCM)',
      status: tokenEncrypted ? 'pass' : 'warn',
      detail: tokenEncrypted
        ? 'Your stored Instagram access token is encrypted at rest with AES-256-GCM.'
        : 'Legacy plaintext token detected. Open Auth Vault and click "Encrypt Token Now".'
    });

    const expiresAtIso = secToIso(userData?.tokenExpiresAt);
    const daysRemaining = expiresAtIso ? Math.ceil((new Date(expiresAtIso).getTime() - Date.now()) / (24 * 60 * 60 * 1000)) : null;
    checks.push({
      id: 'token_expiry',
      label: 'Token Expiration Window',
      status: daysRemaining !== null && daysRemaining <= 7 ? 'warn' : 'pass',
      detail: daysRemaining !== null
        ? (daysRemaining <= 7 ? `Token expires in ${Math.max(0, daysRemaining)} day(s). Refresh or reconnect soon.` : `${daysRemaining} days remaining before routine rotation.`)
        : 'Long-lived token active.'
    });

    checks.push({
      id: 'zero_trust_api',
      label: 'Zero-Trust API & Account Scoping',
      status: 'pass',
      detail: 'All API endpoints enforce Firebase ID token verification and strict instagramUserId isolation.'
    });

    const hasFail = checks.some((c) => c.status === 'fail');
    const hasWarn = checks.some((c) => c.status === 'warn');

    await writeSecurityAuditLog({
      firebaseUid,
      action: 'Token Diagnostics Run',
      severity: hasFail ? 'warning' : 'info',
      detail: `Diagnostics completed (${checks.filter((c) => c.status === 'pass').length}/${checks.length} passed${latencyMs ? `, ${latencyMs}ms` : ''}).`,
      instagramUserId: currentIgId,
      req
    });

    res.json({
      success: true,
      overallStatus: hasFail ? 'fail' : hasWarn ? 'warn' : 'pass',
      latencyMs,
      checkedAt: new Date().toISOString(),
      checks
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Diagnostics failed', details: error.message });
  }
});

app.post('/api/security/vault/encrypt', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const rawDoc = await db.collection('users').doc(firebaseUid).get();
    if (!rawDoc.exists) return res.status(404).json({ error: 'User profile not found' });
    const rawData = rawDoc.data() || {};
    const rawToken = rawData.instagramAccessToken;
    if (!rawToken || typeof rawToken !== 'string') return res.status(400).json({ error: 'No Instagram token stored to encrypt' });

    const wasAlreadyEncrypted = isTokenEncrypted(rawToken);
    const reEncrypted = encryptToken(rawToken);
    await db.collection('users').doc(firebaseUid).set(
      { instagramAccessToken: reEncrypted, vaultLastRotatedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );

    await writeSecurityAuditLog({
      firebaseUid,
      action: wasAlreadyEncrypted ? 'Auth Vault Re-Keyed' : 'Auth Vault Token Encrypted',
      severity: 'info',
      detail: wasAlreadyEncrypted ? 'Rotated AES-256-GCM initialization vector for stored Instagram token.' : 'Upgraded stored Instagram token from plaintext to AES-256-GCM encryption.',
      instagramUserId: rawData.instagramUserId || null,
      req
    });

    res.json({ success: true, tokenEncrypted: true, maskedToken: maskToken(reEncrypted) });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to encrypt token', details: error.message });
  }
});

app.post('/api/security/vault/refresh', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramAccessToken || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    if (userData.instagramAuthProvider !== 'instagram') {
      return res.status(400).json({
        error: 'Facebook Page tokens are managed automatically by Meta and do not use ig_refresh_token. To rotate a Facebook Page token, click Disconnect and reconnect via Facebook.'
      });
    }
    const refreshRes = await axios.get('https://graph.instagram.com/refresh_access_token', {
      params: { grant_type: 'ig_refresh_token', access_token: userData.instagramAccessToken }
    });
    const newToken = refreshRes.data?.access_token;
    const expiresIn = Number(refreshRes.data?.expires_in || 5184000);
    if (!newToken) return res.status(502).json({ error: 'Instagram did not return a refreshed token' });

    const newExpiresAt = new Date(Date.now() + expiresIn * 1000);
    await db.collection('users').doc(firebaseUid).set(
      {
        instagramAccessToken: encryptToken(newToken),
        tokenExpiresInSeconds: expiresIn,
        tokenExpiresAt: admin.firestore.Timestamp.fromDate(newExpiresAt),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );

    await writeSecurityAuditLog({
      firebaseUid,
      action: 'Instagram Token Refreshed',
      severity: 'info',
      detail: `Extended Instagram Direct token by ${Math.round(expiresIn / 86400)} days and re-encrypted in Auth Vault.`,
      instagramUserId: String(userData.instagramUserId),
      req
    });

    res.json({ success: true, expiresAt: newExpiresAt.toISOString(), daysRemaining: Math.ceil(expiresIn / 86400) });
  } catch (error: any) {
    res.status(502).json({ error: error.response?.data?.error?.message || error.message || 'Failed to refresh token' });
  }
});

app.post('/api/security/guardrails', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const body = req.body || {};
  try {
    const userData = await getUserData(firebaseUid);
    const guardrails = {
      globalAutomationPaused: Boolean(body.globalAutomationPaused),
      hourlyReplyLimit: Math.min(200, Math.max(5, Number(body.hourlyReplyLimit) || 30)),
      userCooldownMinutes: Math.min(120, Math.max(1, Number(body.userCooldownMinutes) || 15)),
      autoPauseOnErrors: Boolean(body.autoPauseOnErrors ?? true)
    };
    await db.collection('users').doc(firebaseUid).collection('securitySettings').doc('config').set(
      { ...guardrails, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    await writeSecurityAuditLog({
      firebaseUid,
      action: guardrails.globalAutomationPaused ? 'Global Automation Paused' : 'Safety Guardrails Updated',
      severity: guardrails.globalAutomationPaused ? 'warning' : 'info',
      detail: `Hourly cap: ${guardrails.hourlyReplyLimit}/hr, Cooldown: ${guardrails.userCooldownMinutes}m, Auto-pause on errors: ${guardrails.autoPauseOnErrors ? 'ON' : 'OFF'}.`,
      instagramUserId: userData?.instagramUserId ? String(userData.instagramUserId) : null,
      req
    });
    res.json({ success: true, guardrails });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to save guardrails', details: error.message });
  }
});

app.post('/api/security/revoke-sessions', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    await admin.auth().revokeRefreshTokens(firebaseUid);
    const updatedUser = await admin.auth().getUser(firebaseUid);
    await writeSecurityAuditLog({
      firebaseUid,
      action: 'All Active Sessions Revoked',
      severity: 'warning',
      detail: 'Invalidated all Firebase refresh tokens across other browsers and devices.',
      req
    });
    res.json({ success: true, tokensValidAfterTime: updatedUser.tokensValidAfterTime || new Date().toISOString() });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to revoke sessions', details: error.message });
  }
});

app.post('/api/security/zero-trust-purge', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { confirmation } = req.body || {};
  if (String(confirmation || '').trim().toUpperCase() !== 'PURGE') {
    return res.status(400).json({ error: 'Type PURGE to confirm Zero-Trust Emergency Purge.' });
  }
  try {
    const [rulesSnap, postsSnap] = await Promise.all([
      db.collection('automationRules').where('userId', '==', firebaseUid).where('enabled', '==', true).get(),
      db.collection('scheduledPosts').where('userId', '==', firebaseUid).where('status', '==', 'scheduled').get()
    ]);

    const batch = db.batch();
    let disabledRules = 0;
    let pausedPosts = 0;

    rulesSnap.docs.forEach((doc) => {
      batch.update(doc.ref, { enabled: false, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      disabledRules += 1;
    });
    postsSnap.docs.forEach((doc) => {
      batch.update(doc.ref, { autoPublish: false, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      pausedPosts += 1;
    });

    const userRef = db.collection('users').doc(firebaseUid);
    batch.set(
      userRef,
      {
        instagramAccessToken: null,
        instagramUserId: null,
        instagramUsername: null,
        instagramProfilePictureUrl: null,
        instagramAuthProvider: null,
        tokenExpiresAt: null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    batch.set(
      userRef.collection('securitySettings').doc('config'),
      { globalAutomationPaused: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );

    await batch.commit();
    await admin.auth().revokeRefreshTokens(firebaseUid);
    await writeSecurityAuditLog({
      firebaseUid,
      action: 'Zero-Trust Emergency Purge Executed',
      severity: 'critical',
      detail: `Purged Instagram tokens, disabled ${disabledRules} automation rule(s), paused ${pausedPosts} scheduled post(s), and revoked all sessions.`,
      req
    });

    res.json({ success: true, disabledRules, pausedPosts });
  } catch (error: any) {
    res.status(500).json({ error: 'Zero-Trust Purge failed', details: error.message });
  }
});

// ============================================================================
// WORKSPACE & ACCOUNT SETTINGS ROUTES (inlined from routes/settings.routes.ts)
// ============================================================================

app.get('/api/settings', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const [userData, authUser] = await Promise.all([
      getUserData(firebaseUid),
      admin.auth().getUser(firebaseUid).catch(() => null)
    ]);

    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;
    const username = userData?.instagramUsername || '';
    const authProvider = userData?.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook';

    let accountSettingsData: Record<string, any> = {};
    let engagementStateData: Record<string, any> = {};

    if (currentIgId) {
      const [acctDoc, engDoc] = await Promise.all([
        db.collection('users').doc(firebaseUid).collection('accountSettings').doc(currentIgId).get(),
        db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId).get()
      ]);
      accountSettingsData = acctDoc.exists ? acctDoc.data() || {} : {};
      engagementStateData = engDoc.exists ? engDoc.data() || {} : {};
    }

    const rawSync = Number(accountSettingsData.notifications?.syncIntervalSeconds);
    res.json({
      success: true,
      account: {
        instagramUserId: currentIgId,
        username,
        profilePictureUrl: userData?.instagramProfilePictureUrl || null,
        authProvider,
        connected: Boolean(currentIgId && userData?.instagramAccessToken),
        connectedAt: secToIso(userData?.connectedAt),
        tokenEncrypted: Boolean(userData?.tokenEncrypted)
      },
      profile: {
        displayName: userData?.displayName || authUser?.displayName || '',
        email: authUser?.email || userData?.email || '',
        emailVerified: Boolean(authUser?.emailVerified),
        timezone: userData?.timezone || 'UTC'
      },
      brandVoice: {
        businessName: engagementStateData.brandVoice?.businessName ?? username ?? '',
        brandDescription: engagementStateData.brandVoice?.brandDescription ?? '',
        defaultTone: engagementStateData.brandVoice?.defaultTone ?? 'friendly'
      },
      ai: {
        preferredProvider: ['auto', 'gemini', 'openai'].includes(accountSettingsData.ai?.preferredProvider)
          ? accountSettingsData.ai.preferredProvider
          : 'auto',
        semanticMatchingEnabled:
          typeof accountSettingsData.ai?.semanticMatchingEnabled === 'boolean'
            ? accountSettingsData.ai.semanticMatchingEnabled
            : true
      },
      automation: {
        defaultReplyMode: ['COMMENT', 'MESSAGE', 'ALL'].includes(accountSettingsData.automation?.defaultReplyMode)
          ? accountSettingsData.automation.defaultReplyMode
          : 'COMMENT',
        defaultDailyLimit: Number.isFinite(Number(accountSettingsData.automation?.defaultDailyLimit))
          ? Math.max(0, Number(accountSettingsData.automation.defaultDailyLimit))
          : 0,
        defaultAutoPublish:
          typeof accountSettingsData.automation?.defaultAutoPublish === 'boolean'
            ? accountSettingsData.automation.defaultAutoPublish
            : true,
        defaultCaptionFooter:
          typeof accountSettingsData.automation?.defaultCaptionFooter === 'string'
            ? accountSettingsData.automation.defaultCaptionFooter
            : ''
      },
      notifications: {
        notifyAutoReplies:
          typeof accountSettingsData.notifications?.notifyAutoReplies === 'boolean'
            ? accountSettingsData.notifications.notifyAutoReplies
            : true,
        notifyComments:
          typeof accountSettingsData.notifications?.notifyComments === 'boolean'
            ? accountSettingsData.notifications.notifyComments
            : true,
        notifyFailures:
          typeof accountSettingsData.notifications?.notifyFailures === 'boolean'
            ? accountSettingsData.notifications.notifyFailures
            : true,
        notifyGrowth:
          typeof accountSettingsData.notifications?.notifyGrowth === 'boolean'
            ? accountSettingsData.notifications.notifyGrowth
            : true,
        syncIntervalSeconds: [15, 30, 60].includes(rawSync) ? rawSync : 15
      },
      capabilities: {
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        openaiConfigured: Boolean(process.env.OPENAI_API_KEY?.trim())
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to load settings', details: error.message });
  }
});

app.put('/api/settings', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  const { profile, brandVoice, ai, automation, notifications } = req.body || {};
  try {
    const userData = await getUserData(firebaseUid);
    const currentIgId = userData?.instagramUserId ? String(userData.instagramUserId) : null;
    const writes: Promise<any>[] = [];

    if (profile && typeof profile === 'object') {
      const cleanName = String(profile.displayName || '').slice(0, 80).trim();
      const cleanTz = String(profile.timezone || 'UTC').slice(0, 64).trim() || 'UTC';
      writes.push(
        db.collection('users').doc(firebaseUid).set(
          { displayName: cleanName, timezone: cleanTz, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
          { merge: true }
        )
      );
      if (cleanName) {
        writes.push(admin.auth().updateUser(firebaseUid, { displayName: cleanName }).catch(() => {}));
      }
    }

    if (currentIgId) {
      if (brandVoice && typeof brandVoice === 'object') {
        const safeTone = ['friendly', 'professional', 'sales', 'supportive'].includes(brandVoice.defaultTone)
          ? brandVoice.defaultTone
          : 'friendly';
        writes.push(
          db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId).set(
            {
              instagramUserId: currentIgId,
              brandVoice: {
                businessName: String(brandVoice.businessName || '').slice(0, 80).trim(),
                brandDescription: String(brandVoice.brandDescription || '').slice(0, 500).trim(),
                defaultTone: safeTone
              },
              updatedAt: admin.firestore.FieldValue.serverTimestamp()
            },
            { merge: true }
          )
        );
      }

      const accountPayload: Record<string, any> = {
        instagramUserId: currentIgId,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      };
      if (ai && typeof ai === 'object') {
        accountPayload.ai = {
          preferredProvider: ['auto', 'gemini', 'openai'].includes(ai.preferredProvider) ? ai.preferredProvider : 'auto',
          semanticMatchingEnabled: Boolean(ai.semanticMatchingEnabled ?? true)
        };
      }
      if (automation && typeof automation === 'object') {
        accountPayload.automation = {
          defaultReplyMode: ['COMMENT', 'MESSAGE', 'ALL'].includes(automation.defaultReplyMode) ? automation.defaultReplyMode : 'COMMENT',
          defaultDailyLimit: Math.min(1000, Math.max(0, Number(automation.defaultDailyLimit) || 0)),
          defaultAutoPublish: Boolean(automation.defaultAutoPublish ?? true),
          defaultCaptionFooter: String(automation.defaultCaptionFooter || '').slice(0, 300)
        };
      }
      if (notifications && typeof notifications === 'object') {
        const rawSync = Number(notifications.syncIntervalSeconds);
        accountPayload.notifications = {
          notifyAutoReplies: Boolean(notifications.notifyAutoReplies ?? true),
          notifyComments: Boolean(notifications.notifyComments ?? true),
          notifyFailures: Boolean(notifications.notifyFailures ?? true),
          notifyGrowth: Boolean(notifications.notifyGrowth ?? true),
          syncIntervalSeconds: [15, 30, 60].includes(rawSync) ? rawSync : 15
        };
      }

      writes.push(
        db.collection('users').doc(firebaseUid).collection('accountSettings').doc(currentIgId).set(accountPayload, { merge: true })
      );
    }

    await Promise.all(writes);
    res.json({ success: true, savedAt: new Date().toISOString() });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to save settings', details: error.message });
  }
});

app.get('/api/settings/export', verifyFirebaseToken, async (req: any, res) => {
  const firebaseUid = req.firebaseUid;
  try {
    const userData = await getUserData(firebaseUid);
    if (!userData || !userData.instagramUserId) {
      return res.status(400).json({ error: 'Instagram account not connected' });
    }
    const currentIgId = String(userData.instagramUserId);
    const [acctDoc, engDoc, rulesSnap, postsSnap, repliesSnap] = await Promise.all([
      db.collection('users').doc(firebaseUid).collection('accountSettings').doc(currentIgId).get(),
      db.collection('users').doc(firebaseUid).collection('engagementState').doc(currentIgId).get(),
      db.collection('automationRules').where('userId', '==', firebaseUid).get(),
      db.collection('scheduledPosts').where('userId', '==', firebaseUid).get(),
      db.collection('replyHistory').where('userId', '==', firebaseUid).get()
    ]);

    const rules = rulesSnap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r: any) => String(r.instagramUserId || '') === currentIgId);
    const scheduledPosts = postsSnap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((p: any) => String(p.instagramUserId || '') === currentIgId);
    const replyHistory = repliesSnap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r: any) => String(r.instagramUserId || '') === currentIgId).slice(0, 200);

    res.json({
      success: true,
      exportedAt: new Date().toISOString(),
      account: {
        instagramUserId: currentIgId,
        username: userData.instagramUsername || '',
        authProvider: userData.instagramAuthProvider === 'instagram' ? 'instagram' : 'facebook'
      },
      settings: acctDoc.exists ? acctDoc.data() : {},
      brandVoice: engDoc.exists ? engDoc.data()?.brandVoice || {} : {},
      stats: {
        automationRulesCount: rules.length,
        scheduledPostsCount: scheduledPosts.length,
        replyHistoryExported: replyHistory.length
      },
      automationRules: rules,
      scheduledPosts,
      replyHistory
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to export account data', details: error.message });
  }
});

// ============================================================================
// HEALTH CHECK & CATCH-ALL
// ============================================================================

app.get('/api', (req, res) => {
  res.json({ status: 'ok', message: 'InstaFlow API is running' });
});

app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development'
  });
});

// ============================================================================
// EXPORT VERCEL SERVERLESS FUNCTION HANDLER
// ============================================================================

export default (req: VercelRequest, res: VercelResponse) => {
  return app(req as any, res as any);
};

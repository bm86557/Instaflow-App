import React, { useState, useEffect } from 'react';
import { registerUser, loginUser, resetPassword } from '../lib/firebase.js';
import { motion, AnimatePresence } from 'motion/react';
import { Mail, Lock, ArrowRight, ArrowLeft, Loader2, Layers, CheckCircle2 } from 'lucide-react';

interface AuthProps {
  onSuccess: () => void;
}

type AuthMode = 'login' | 'register' | 'forgot';

export default function Auth({ onSuccess }: AuthProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetSentEmail, setResetSentEmail] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  const getFriendlyErrorMessage = (errorCode: string) => {
    switch (errorCode) {
      case 'auth/email-already-in-use':
        return 'This email is already registered';
      case 'auth/invalid-email':
        return 'Invalid email address';
      case 'auth/weak-password':
        return 'Password should be at least 6 characters';
      case 'auth/user-not-found':
        return 'No account found with this email';
      case 'auth/wrong-password':
        return 'Incorrect password';
      case 'auth/invalid-credential':
        return 'Invalid email or password';
      case 'auth/too-many-requests':
        return 'Too many attempts. Please wait a moment and try again';
      case 'auth/network-request-failed':
        return 'Network error. Check your internet connection';
      default:
        return 'Authentication failed. Please try again';
    }
  };

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setError(null);
    if (nextMode !== 'forgot') {
      setResetSentEmail(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setError(null);

    try {
      const cleanEmail = email.trim();

      if (mode === 'forgot') {
        const result = await resetPassword(cleanEmail);
        if (result.success) {
          setResetSentEmail(cleanEmail);
          setResendCooldown(30);
        } else {
          throw new Error(getFriendlyErrorMessage(result.error || ''));
        }
        return;
      }

      const result =
        mode === 'login'
          ? await loginUser(cleanEmail, password)
          : await registerUser(cleanEmail, password);

      if (result.success) {
        console.log('[Auth] Firebase auth successful:', result.user?.uid);
        setTimeout(() => {
          onSuccess();
        }, 400);
      } else {
        throw new Error(getFriendlyErrorMessage(result.error || ''));
      }
    } catch (err: any) {
      setError(err.message || 'Authentication failed. Please try again');
    } finally {
      setIsLoading(false);
    }
  };

  const heading =
    mode === 'login' ? 'Welcome Back' : mode === 'register' ? 'Create Account' : 'Reset Password';
  const subtitle =
    mode === 'login'
      ? 'Login to your InstaFlow dashboard'
      : mode === 'register'
      ? 'Join the elite Instagram managers'
      : 'Enter your email to receive a Firebase password reset link';

  return (
    <div className="fixed inset-0 z-[100] mesh-bg flex items-center justify-center p-6">
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="max-w-md w-full glass rounded-[2.5rem] p-10 relative overflow-hidden"
      >
        <div className="relative z-10">
          <div className="flex justify-center mb-8">
            <div className="w-16 h-16 bg-gradient-to-tr from-indigo-500 to-purple-600 rounded-2xl flex items-center justify-center glow transform -rotate-6">
              <Layers className="text-white w-8 h-8" />
            </div>
          </div>

          <h2 className="text-3xl font-black text-white tracking-tighter mb-2 text-center">
            {heading}
          </h2>
          <p className="text-white/45 text-center mb-8 text-sm">
            {subtitle}
          </p>

          <AnimatePresence mode="wait">
            {mode === 'forgot' && resetSentEmail && (
              <motion.div
                key="reset-sent"
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                className="mb-5 p-4 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-left space-y-1.5"
              >
                <div className="flex items-center gap-2 text-emerald-300 text-xs font-bold uppercase tracking-wider">
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                  Reset Link Sent
                </div>
                <p className="text-xs text-white/75 leading-relaxed">
                  If an account exists for <span className="font-semibold text-white">{resetSentEmail}</span>, a password reset link has been sent. Please check your <strong>Inbox</strong> and <strong>Spam</strong> folder.
                </p>
              </motion.div>
            )}
          </AnimatePresence>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="relative group">
              <Mail className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-white/20 group-focus-within:text-indigo-400 transition-colors" />
              <input
                type="email"
                placeholder="Email Address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="w-full bg-white/5 border border-white/10 rounded-xl py-4 pl-12 pr-4 text-white focus:outline-none focus:border-indigo-500/50 focus:bg-white/10 transition-all shadow-inner"
              />
            </div>

            {mode !== 'forgot' && (
              <div className="space-y-2">
                <div className="relative group">
                  <Lock className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-white/20 group-focus-within:text-indigo-400 transition-colors" />
                  <input
                    type="password"
                    placeholder="Password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    className="w-full bg-white/5 border border-white/10 rounded-xl py-4 pl-12 pr-4 text-white focus:outline-none focus:border-indigo-500/50 focus:bg-white/10 transition-all shadow-inner"
                  />
                </div>

                {mode === 'login' && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => switchMode('forgot')}
                      className="text-[11px] font-semibold text-indigo-300 hover:text-white transition-colors"
                    >
                      Forgot password?
                    </button>
                  </div>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={isLoading || (mode === 'forgot' && resendCooldown > 0)}
              className="w-full bg-white hover:scale-[1.02] active:scale-[0.98] transition-all py-4 rounded-xl flex items-center justify-center gap-3 shadow-2xl shadow-indigo-500/20 disabled:opacity-50 disabled:hover:scale-100"
            >
              {isLoading ? (
                <Loader2 className="w-5 h-5 text-indigo-900 animate-spin" />
              ) : (
                <ArrowRight className="w-5 h-5 text-indigo-900" />
              )}
              <span className="text-indigo-900 font-black uppercase tracking-widest text-xs">
                {mode === 'login'
                  ? 'Access Dashboard'
                  : mode === 'register'
                  ? 'Register Now'
                  : resendCooldown > 0
                  ? `Resend Link in ${resendCooldown}s`
                  : resetSentEmail
                  ? 'Resend Reset Link'
                  : 'Send Reset Link'}
              </span>
            </button>
          </form>

          {error && (
            <motion.p
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              className="mt-4 text-red-400 text-[11px] font-bold uppercase tracking-wider text-center"
            >
              {error}
            </motion.p>
          )}

          <div className="mt-8 pt-6 border-t border-white/5 text-center">
            {mode === 'forgot' ? (
              <button
                type="button"
                onClick={() => switchMode('login')}
                className="inline-flex items-center gap-1.5 text-white/50 text-xs font-bold uppercase tracking-wider hover:text-indigo-300 transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back to Login
              </button>
            ) : (
              <button
                type="button"
                onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
                className="text-white/40 text-[10px] font-bold uppercase tracking-wider hover:text-indigo-400 transition-colors"
              >
                {mode === 'login' ? "Don't have an account? Sign Up" : 'Already have an account? Login'}
              </button>
            )}
          </div>
        </div>
      </motion.div>
    </div>
  );
}

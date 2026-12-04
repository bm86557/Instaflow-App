// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
import { getAnalytics } from "firebase/analytics";
import { getAuth, createUserWithEmailAndPassword, 
         signInWithEmailAndPassword, signOut, 
         onAuthStateChanged, 
         sendPasswordResetEmail} from "firebase/auth";

// Your web app's Firebase configuration (loaded strictly from environment variables)
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
const analytics =
  typeof window !== 'undefined' && firebaseConfig.measurementId
    ? getAnalytics(app)
    : null;

// Initialize Firebase Authentication and export it
export const auth = getAuth(app);

export const registerUser = async(email,password) =>{
  try {
    const userCredentials = await createUserWithEmailAndPassword(auth,email,password);
    return {success: true,user: userCredentials.user}
  } catch (error) {
    return { success: false, error: error.code, message: error.message }
  }
};
export const loginUser = async(email,password) =>{
  try {
     const userCredentials = await signInWithEmailAndPassword(auth,email,password);
     return {success: true ,user: userCredentials.user};
  } catch (error) {
    return { success: false, error: error.code, message: error.message }
  }
};
export const logoutUser = async() => {
  try {
    await signOut(auth);
    return {success: true};
  } catch (error) {
    return {success:false, error: error.message};
  }
};
export const resetPassword = async (email) => {
  const cleanEmail = String(email || '').trim();
  if (!cleanEmail) {
    return { success: false, error: 'auth/invalid-email', message: 'Please enter a valid email address.' };
  }

  try {
    const actionCodeSettings =
      typeof window !== 'undefined' && window.location?.origin
        ? { url: window.location.origin, handleCodeInApp: false }
        : undefined;

    try {
      await sendPasswordResetEmail(auth, cleanEmail, actionCodeSettings);
    } catch (innerError) {
      // If the current origin isn't whitelisted in Firebase Authorized Domains yet, retry with Firebase default redirect
      if (
        innerError?.code === 'auth/unauthorized-continue-uri' ||
        innerError?.code === 'auth/invalid-continue-uri'
      ) {
        await sendPasswordResetEmail(auth, cleanEmail);
      } else {
        throw innerError;
      }
    }

    return { success: true };
  } catch (error) {
    return { success: false, error: error.code || 'auth/unknown', message: error.message };
  }
};
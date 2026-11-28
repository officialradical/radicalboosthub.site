// Browser entry for customer accounts (Netlify Identity). Bundled to public/js/identity.js at build time.
import {
  login, signup, logout, getUser, handleAuthCallback, requestPasswordRecovery, updateUser,
  onAuthChange, AuthError, MissingIdentityError,
} from '@netlify/identity'

window.rbhAuth = {
  login, signup, logout, getUser, handleAuthCallback, requestPasswordRecovery, updateUser, onAuthChange,
  AuthError, MissingIdentityError,
}
window.dispatchEvent(new Event('rbh-auth-ready'))

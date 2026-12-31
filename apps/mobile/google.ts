import { Platform } from 'react-native';
import { GoogleSignin } from '@react-native-google-signin/google-signin';

const scope = 'https://www.googleapis.com/auth/drive.file';
const iosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
export type Account = { id: string; email: string };
export async function connect() {
  if (Platform.OS === 'ios' && !iosClientId)
    throw new Error('This build needs Google registration before Drive can connect.');
  GoogleSignin.configure({ iosClientId, scopes: [scope] });
  await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
  const response = await GoogleSignin.signIn();
  if (response.type === 'cancelled') return;
  const { id, email } = response.data.user;
  if (!response.data.scopes.includes(scope)) {
    const grant = await GoogleSignin.addScopes({ scopes: [scope] });
    if (
      grant?.type !== 'success' ||
      grant.data.user.id !== id ||
      !grant.data.scopes.includes(scope)
    )
      throw new Error('Drive file access is required.');
  }
  return { id, email };
}
export async function access(account: Account) {
  const { accessToken } = await GoogleSignin.getTokens();
  if (GoogleSignin.getCurrentUser()?.user.id !== account.id)
    throw new Error('Reconnect your Google account.');
  return accessToken;
}
export async function disconnect() {
  await GoogleSignin.signOut();
}

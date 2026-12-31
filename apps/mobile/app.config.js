const iosClient = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
const identifier = 'ai.asleep.listener';
module.exports = {
  name: 'Listener.AI',
  owner: 'asleep_ai',
  extra: { eas: { projectId: '374b8f91-9569-4cbf-865b-a45c542b1f18' } },
  slug: 'listener-ai',
  version: require('./package.json').version,
  platforms: ['ios', 'android'],
  icon: '../../assets/icon.png',
  ios: { bundleIdentifier: identifier, appleTeamId: 'M49GZVCJ3B', supportsTablet: true },
  android: {
    package: identifier,
    allowBackup: false,
    blockedPermissions: [
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
    ],
  },
  plugins: [
    [
      'expo-audio',
      {
        microphonePermission: 'Allow Listener.AI to record meetings.',
        enableBackgroundRecording: true,
        enableBackgroundPlayback: false,
      },
    ],
    ['expo-secure-store', { faceIDPermission: false }],
    'expo-sqlite',
    ...(iosClient
      ? [
          [
            '@react-native-google-signin/google-signin',
            { iosUrlScheme: iosClient.split('.').reverse().join('.') },
          ],
        ]
      : []),
  ],
};

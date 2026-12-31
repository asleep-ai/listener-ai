const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
config.watchFolders = ['../../packages/core', '../../src', '../../assets'].map((dir) =>
  path.resolve(__dirname, dir),
);
module.exports = config;

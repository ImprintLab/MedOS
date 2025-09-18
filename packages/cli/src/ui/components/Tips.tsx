/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Box, Text } from 'ink';
import { Colors } from '../colors.js';
import { type Config, getAllGeminiMdFilenames } from '@medos/medos-core';

interface TipsProps {
  config: Config;
}

export const Tips: React.FC<TipsProps> = ({ config }) => {
  const geminiMdFileCount = config.getGeminiMdFileCount();
  const contextNames = getAllGeminiMdFilenames();
  const allNamesTheSame = new Set(contextNames).size < 2;
  const contextNameForTip = allNamesTheSame ? contextNames[0] : 'context';
  return (
    <Box flexDirection="column">
      <Text color={Colors.Foreground}>Tips for getting started:</Text>
      <Text color={Colors.Foreground}>
        1. Ask questions, edit files, or run commands.
      </Text>
      <Text color={Colors.Foreground}>
        2. Be specific for the best results.
      </Text>
      {geminiMdFileCount === 0 && (
        <Text color={Colors.Foreground}>
          3. Create{' '}
          <Text bold color={Colors.AccentPurple}>
            {contextNameForTip}
          </Text>{' '}
          files to customize your interactions with MedOS.
        </Text>
      )}
      <Text color={Colors.Foreground}>
        {geminiMdFileCount === 0 ? '4.' : '3.'}{' '}
        <Text bold color={Colors.AccentPurple}>
          /help
        </Text>{' '}
        for more information.
      </Text>
      <Text color={Colors.Foreground}>
        {geminiMdFileCount === 0 ? '5.' : '4.'}{' '}
        Edit <Text bold color={Colors.AccentPurple}>.medos/settings.json</Text> to configure MedOS.
      </Text>
    </Box>
  );
};

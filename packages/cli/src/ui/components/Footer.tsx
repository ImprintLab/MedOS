/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { tildeifyPath } from '@medos/medos-core';
import { ConsoleSummaryDisplay } from './ConsoleSummaryDisplay.js';
import process from 'node:process';
import Gradient from 'ink-gradient';
import { MemoryUsageDisplay } from './MemoryUsageDisplay.js';
import { ContextUsageDisplay } from './ContextUsageDisplay.js';
import { DebugProfiler } from './DebugProfiler.js';

import { useTerminalSize } from '../hooks/useTerminalSize.js';

interface FooterProps {
  model: string;
  targetDir: string;
  branchName?: string;
  debugMode: boolean;
  debugMessage: string;
  corgiMode: boolean;
  errorCount: number;
  showErrorDetails: boolean;
  showMemoryUsage?: boolean;
  promptTokenCount: number;
  nightly: boolean;
  vimMode?: string;
  isTrustedFolder?: boolean;
}

export const Footer: React.FC<FooterProps> = ({
  model,
  targetDir,
  branchName,
  debugMode,
  debugMessage,
  corgiMode,
  errorCount,
  showErrorDetails,
  showMemoryUsage,
  promptTokenCount,
  nightly,
  vimMode,
  isTrustedFolder,
}) => {
  // Keep hook call to maintain potential future responsive behavior
  useTerminalSize();

  // Always show full (tildeified) path regardless of terminal width
  const displayPath = tildeifyPath(targetDir);

  // Determine sandbox/trust label content (if any)
  const middleContent =
    isTrustedFolder === false ? (
      <Text color={theme.status.warning}>untrusted</Text>
    ) : process.env['SANDBOX'] && process.env['SANDBOX'] !== 'sandbox-exec' ? (
      <Text color="green">
        {process.env['SANDBOX'].replace(/^gemini-(?:cli-)?/, '')}
      </Text>
    ) : process.env['SANDBOX'] === 'sandbox-exec' ? (
      <Text color={theme.status.warning}>
        macOS Seatbelt{' '}
        <Text color={theme.text.secondary}>
          ({process.env['SEATBELT_PROFILE']})
        </Text>
      </Text>
    ) : null;

  return (
    <Box width="100%" flexDirection="row" alignItems="center">
      <Box>
        {debugMode && <DebugProfiler />}
        {vimMode && <Text color={theme.text.secondary}>[{vimMode}] </Text>}
        {nightly ? (
          <Gradient colors={theme.ui.gradient}>
            <Text>
              {displayPath}
              {branchName && <Text> ({branchName}*)</Text>}
            </Text>
          </Gradient>
        ) : (
          <Text color={theme.text.link}>
            {displayPath}
            {branchName && (
              <Text color={theme.text.secondary}> ({branchName}*)</Text>
            )}
          </Text>
        )}
        {debugMode && (
          <Text color={theme.status.error}>
            {' ' + (debugMessage || '--debug')}
          </Text>
        )}
      </Box>

      {/* Separator: explicit spaces to ensure visible gap across terminals */}
      <Text>{"        "}</Text>

      {/* Right Section: Context usage, optional middle info, and Console Summary */}
      <Box alignItems="center">
        <Text color={theme.text.accent}>
          <ContextUsageDisplay
            promptTokenCount={promptTokenCount}
            model={model}
          />
          {/* Hint text for readability; ContextUsageDisplay already includes details */}
          <Text> </Text>
          <Text>(tokens used)</Text>
        </Text>
        {middleContent && (
          <Text>
            {' '}
            <Text color={theme.ui.symbol}>| </Text>
            {middleContent}
          </Text>
        )}
        {corgiMode && (
          <Text>
            <Text color={theme.ui.symbol}>| </Text>
            <Text color={theme.status.error}>▼</Text>
            <Text color={theme.text.primary}>(´</Text>
            <Text color={theme.status.error}>ᴥ</Text>
            <Text color={theme.text.primary}>`)</Text>
            <Text color={theme.status.error}>▼ </Text>
          </Text>
        )}
        {!showErrorDetails && errorCount > 0 && (
          <Box>
            <Text color={theme.ui.symbol}>| </Text>
            <ConsoleSummaryDisplay errorCount={errorCount} />
          </Box>
        )}
        {showMemoryUsage && <MemoryUsageDisplay />}
      </Box>
    </Box>
  );
};

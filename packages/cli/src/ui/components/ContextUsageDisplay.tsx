/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { tokenLimit } from '@medos/medos-core';

export const ContextUsageDisplay = ({
  promptTokenCount,
  model,
}: {
  promptTokenCount: number;
  model: string;
}) => {
  const percentage = promptTokenCount / tokenLimit(model);

  return (
    <Text>
      {`${((1 - percentage) * 100).toFixed(0)}% context left (${promptTokenCount} tokens used)`}
    </Text>
  );
};

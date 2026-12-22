import { ROLE_ENUM } from '@kiranaos/contracts';
import { cn } from '@kiranaos/ui';
import { describe, expect, it } from 'vitest';

describe('@kiranaos/web stub', () => {
  it('resolves workspace contracts and ui helpers', () => {
    expect(ROLE_ENUM).toHaveLength(5);
    expect(cn('p-2', 'p-4')).toBe('p-4');
  });
});

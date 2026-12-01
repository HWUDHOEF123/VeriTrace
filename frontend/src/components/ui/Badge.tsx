import type { ComponentProps } from 'react';

interface BadgeProps extends ComponentProps<'span'> {
  variant?: 'neutral' | 'success' | 'warning' | 'danger' | 'info';
}

export function Badge({ variant = 'neutral', className, ...props }: BadgeProps) {
  return <span {...props} className={className ? `vt-ui-badge ${className}` : 'vt-ui-badge'} data-variant={variant} />;
}

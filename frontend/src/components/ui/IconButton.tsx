import { Button, type ButtonProps } from './Button';

interface IconButtonProps extends Omit<ButtonProps, 'aria-label'> {
  label: string;
}

export function IconButton({ label, title = label, className, ...props }: IconButtonProps) {
  return <Button {...props} aria-label={label} title={title}
    className={className ? `vt-btn-icon ${className}` : 'vt-btn-icon'} />;
}

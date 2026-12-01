export interface CanvasCommand {
  run: () => void;
  disabled?: boolean;
  disabledReason?: string;
  title?: string;
}

export function runCommand(command?: CanvasCommand): boolean {
  if (!command || command.disabled || command.disabledReason) return false;
  command.run();
  return true;
}

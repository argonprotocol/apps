import { confirm as nativeConfirm } from '@tauri-apps/plugin-dialog';

export { ask, message, open, save } from '@tauri-apps/plugin-dialog';

type ConfirmationResponse = { title: string; accepted: boolean };
let nextConfirmation: ConfirmationResponse | undefined;

export const confirm: typeof nativeConfirm = (message, options) => {
  const title = typeof options === 'string' ? options : options?.title;
  if (nextConfirmation && nextConfirmation.title === title) {
    const { accepted } = nextConfirmation;
    nextConfirmation = undefined;
    return Promise.resolve(accepted);
  }
  return nativeConfirm(message, options);
};

export function respondToNextConfirmation(response: ConfirmationResponse): void {
  nextConfirmation = response;
}

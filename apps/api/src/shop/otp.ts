export const OTP_SENDER = Symbol('OTP_SENDER');
export interface OtpSender { readonly enabled: boolean; send(phone: string, code: string): Promise<void> }
/** Open issue 7: no provider yet. SRS 3.1 then creates a new file, which staff may merge. */
export const disabledOtpSender: OtpSender = { enabled: false, send: async () => { throw new Error('No OTP provider'); } };

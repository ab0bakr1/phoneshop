/** SRS 13.1, open issue 8: no provider chosen. Like OTP: implement this and add a dispatcher when one is. */
export interface NotificationChannel { readonly enabled: boolean; send(userId: string, title: string, body: string): Promise<void> }
export const disabledChannel: NotificationChannel = { enabled: false, send: async () => {} };

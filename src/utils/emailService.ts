export interface EmailDispatchPayload {
  to: string;
  subject: string;
  body: string;
  replyTo?: string | null;
  fromName?: string | null;
}

export interface EmailDispatchResult {
  delivered: boolean;
  mode: 'webhook' | 'simulated';
  messageId: string;
  sentAt: Date;
  error?: string;
}

/**
 * Dispatches an approved client email.
 * - If EMAIL_WEBHOOK_URL is configured, posts JSON payload to the configured email API/webhook.
 * - Otherwise logs a structured dispatch record and succeeds in simulated mode so local/staging
 *   workflows work reliably without external SMTP credentials.
 */
export const sendClientEmail = async (
  payload: EmailDispatchPayload
): Promise<EmailDispatchResult> => {
  const sentAt = new Date();
  const webhookUrl = process.env.EMAIL_WEBHOOK_URL?.trim();

  if (webhookUrl) {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (process.env.EMAIL_WEBHOOK_TOKEN?.trim()) {
        headers.Authorization = `Bearer ${process.env.EMAIL_WEBHOOK_TOKEN.trim()}`;
      }

      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: payload.to,
          subject: payload.subject,
          text: payload.body,
          replyTo: payload.replyTo || undefined,
          fromName: payload.fromName || 'CA ProFlow',
        }),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return {
          delivered: false,
          mode: 'webhook',
          messageId: `err-${Date.now()}`,
          sentAt,
          error: `Email gateway returned HTTP ${response.status}${text ? `: ${text}` : ''}`,
        };
      }

      return {
        delivered: true,
        mode: 'webhook',
        messageId: `wh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sentAt,
      };
    } catch (err: any) {
      return {
        delivered: false,
        mode: 'webhook',
        messageId: `err-${Date.now()}`,
        sentAt,
        error: err?.message || 'Failed to connect to email gateway',
      };
    }
  }

  const messageId = `sim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  if (process.env.NODE_ENV !== 'test') {
    console.log(
      `[CA ProFlow Email] Dispatched (${messageId}) -> To: ${payload.to} | Subject: ${payload.subject}`
    );
  }
  return {
    delivered: true,
    mode: 'simulated',
    messageId,
    sentAt,
  };
};


import nodemailer from 'nodemailer';

export interface StoppedSessionAlertItem {
  sessionId: string;
  title: string;
  gameName: string;
  reason: string;
  stoppedAt: number;
  elapsedMs: number;
  errorDetail?: string | null;
}

const DEFAULT_NOTIFY_EMAIL = 'sonvo3200@gmail.com';
const VIETNAM_TIMEZONE = 'Asia/Ho_Chi_Minh';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatVietnamDateTime(ts: number): string {
  try {
    return (
      new Intl.DateTimeFormat('vi-VN', {
        timeZone: VIETNAM_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(new Date(ts)) + ' (GMT+7)'
    );
  } catch {
    return new Date(ts).toISOString();
  }
}

export function isEmailAlertConfigured(): boolean {
  const user = (process.env.SMTP_USER ?? '').trim();
  const pass = (process.env.SMTP_PASS ?? '').replace(/\s+/g, '');
  return Boolean(user && pass);
}

export async function verifyEmailAlertTransport(): Promise<{
  configured: boolean;
  verified: boolean;
  error: string | null;
}> {
  const smtpUser = (process.env.SMTP_USER ?? '').trim();
  const smtpPass = (process.env.SMTP_PASS ?? '').replace(/\s+/g, '');
  if (!smtpUser || !smtpPass) {
    return { configured: false, verified: false, error: 'Missing SMTP_USER or SMTP_PASS' };
  }
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: smtpUser, pass: smtpPass },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 6000,
  });
  try {
    await transporter.verify();
    return { configured: true, verified: true, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { configured: true, verified: false, error: msg };
  } finally {
    transporter.close();
  }
}

export async function sendStoppedSessionsAlertEmail(
  items: StoppedSessionAlertItem[]
): Promise<boolean> {
  if (items.length === 0) return false;

  const smtpUser = (process.env.SMTP_USER ?? '').trim();
  const smtpPass = (process.env.SMTP_PASS ?? '').replace(/\s+/g, '');
  const toEmail = (process.env.NOTIFY_EMAIL ?? '').trim() || DEFAULT_NOTIFY_EMAIL;

  if (!smtpUser || !smtpPass) {
    console.warn(
      `[EmailAlert] Skipped sending stop alert for ${items.length} session(s): SMTP_USER or SMTP_PASS is not configured in Secrets.`
    );
    return false;
  }

  const uniqueReasons = Array.from(
    new Set(items.map((item) => item.reason.trim()).filter(Boolean))
  );
  const summaryReason = uniqueReasons.join('; ') || 'Hệ thống dừng phiên ngoài thao tác web';
  const eventStoppedAt = Math.max(...items.map((item) => item.stoppedAt));
  const uniqueErrors = Array.from(
    new Set(items.map((item) => item.errorDetail?.trim()).filter((v): v is string => Boolean(v)))
  );
  const detailLineText = `${summaryReason} · Lúc ${formatVietnamDateTime(eventStoppedAt)}`;

  const formatSessionLabel = (item: StoppedSessionAlertItem) =>
    item.gameName && item.gameName !== item.title
      ? `${item.title} (${item.gameName})`
      : item.title;

  const appUrl = (process.env.APP_URL ?? '').trim();
  const subject =
    items.length === 1
      ? `[MicroEmu Web] Phiên "${items[0].title}" đã bị dừng bởi hệ thống`
      : `[MicroEmu Web] ${items.length} phiên giả lập đã bị dừng bởi hệ thống`;

  const textLines: string[] = [
    `Chi tiết: ${detailLineText}`,
    ...(uniqueErrors.length > 0 ? [`Lỗi: ${uniqueErrors.join(' | ')}`] : []),
    ``,
    items.length === 1
      ? `Phiên trong sự kiện:`
      : `Các phiên trong sự kiện (${items.length}):`,
    ...items.map((item) => `- ${formatSessionLabel(item)}`),
  ];

  if (appUrl) {
    textLines.push('', `Mở bảng điều khiển: ${appUrl}`);
  }

  const sessionListHtml = items
    .map(
      (item) =>
        `<li style="margin:4px 0;color:#0f172a;font-size:14px;font-weight:500;">${escapeHtml(
          formatSessionLabel(item)
        )}</li>`
    )
    .join('');

  const errorHtml =
    uniqueErrors.length > 0
      ? `<div style="margin:10px 0 0 0;padding:8px 10px;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;color:#991b1b;font-family:monospace;font-size:12px;white-space:pre-wrap;">${escapeHtml(
          uniqueErrors.join('\n')
        )}</div>`
      : '';

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;color:#0f172a;">
      <div style="background:#0f172a;color:#f8fafc;padding:14px 18px;border-radius:10px 10px 0 0;">
        <div style="font-size:15px;font-weight:700;">MicroEmu Web — Thông báo dừng phiên</div>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:none;border-radius:0 0 10px 10px;padding:16px 18px;background:#ffffff;">
        <p style="margin:0;font-size:14px;color:#334155;">
          <strong>Chi tiết:</strong> ${escapeHtml(detailLineText)}
        </p>
        ${errorHtml}
        <div style="margin-top:12px;font-size:13px;font-weight:600;color:#475569;">
          ${items.length === 1 ? 'Phiên bị dừng:' : `Các phiên bị dừng (${items.length}):`}
        </div>
        <ul style="margin:6px 0 0 0;padding-left:18px;">
          ${sessionListHtml}
        </ul>
        ${
          appUrl
            ? `<p style="margin:16px 0 0 0;font-size:13px;"><a href="${escapeHtml(appUrl)}" style="display:inline-block;padding:9px 15px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">Mở MicroEmu Web</a></p>`
            : ''
        }
      </div>
    </div>
  `;

  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 6000,
  });

  try {
    await transporter.sendMail({
      from: `"MicroEmu Web" <${smtpUser}>`,
      to: toEmail,
      subject,
      text: textLines.join('\n'),
      html,
    });
    console.log(`[EmailAlert] Sent stop notification for ${items.length} session(s) to ${toEmail}.`);
    return true;
  } catch (err) {
    console.error('[EmailAlert] Failed to send stop alert email:', err);
    return false;
  } finally {
    transporter.close();
  }
}

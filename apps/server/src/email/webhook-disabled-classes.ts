// Mail class for the "webhook disabled after failing" notice. In its own module to avoid an import
// cycle (see seat-overage-classes.ts). The row stores the webhook id in `notification_id`. The
// builder reads the URL and last error at send time.
export const WEBHOOK_DISABLED_ADMIN_CLASS = 'webhook_disabled_admin'

-- Watch scopes and notification preferences. They only narrow what is sent, never what a member
-- may read. Defaults keep all notifications on.

-- Per watch: event mask (empty = member default), mute, and the 'subtree' scope that covers
-- descendant pages.
ALTER TABLE watches ADD COLUMN IF NOT EXISTS event_mask TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE watches ADD COLUMN IF NOT EXISTS muted BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE watches DROP CONSTRAINT IF EXISTS watches_resource_type_check;
ALTER TABLE watches ADD CONSTRAINT watches_resource_type_check CHECK (resource_type IN ('page', 'space', 'subtree'));

-- Member defaults: a global off switch and the event mask inherited by watches without one.
ALTER TABLE members ADD COLUMN IF NOT EXISTS notifications_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE members ADD COLUMN IF NOT EXISTS default_event_mask TEXT[] NOT NULL DEFAULT '{}';

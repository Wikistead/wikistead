-- Why a member is deactivated. 'scim' releases the seat; 'downgrade_freeze' keeps it billable.
-- Both block login and are reversible. NULL for active members.
ALTER TABLE members ADD COLUMN IF NOT EXISTS deactivation_reason TEXT;

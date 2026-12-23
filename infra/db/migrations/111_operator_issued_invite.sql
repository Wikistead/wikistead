-- Mark the invite issued by operator break-glass recovery. The SSO-required setting refuses
-- password invites both at issue and at acceptance, so the exemption must travel with the invite.
-- It applies to that one invite and expires with it.
ALTER TABLE invites ADD COLUMN operator_issued BOOLEAN NOT NULL DEFAULT false;

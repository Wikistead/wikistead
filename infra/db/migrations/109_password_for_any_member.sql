-- Any existing member may be given a password, including SSO members (`wc<conn>_` subjects), for
-- break-glass access when the IdP is down. So drop the `wlocal_` CHECK from 105. External IdPs
-- still cannot assert reserved subjects; the ingress validators enforce that.
ALTER TABLE local_credentials DROP CONSTRAINT IF EXISTS local_credentials_member_sub_check;

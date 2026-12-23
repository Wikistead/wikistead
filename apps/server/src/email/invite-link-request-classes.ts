// The mail classes of invite-link join requests (approval on).
//   invite_link_request_admin:    to every active admin, join requests are waiting (at most daily per link)
//   invite_link_request_approved: to the requester, now a member, you can sign in
//   invite_link_request_denied:   to the requester's verified address (not a member), the request was declined
export const INVITE_LINK_REQUEST_ADMIN_CLASS = 'invite_link_request_admin'
export const INVITE_LINK_REQUEST_APPROVED_CLASS = 'invite_link_request_approved'
export const INVITE_LINK_REQUEST_DENIED_CLASS = 'invite_link_request_denied'

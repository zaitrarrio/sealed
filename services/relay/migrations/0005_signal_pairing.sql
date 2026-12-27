-- Existing records are retained. A legacy invitation has no identity proof
-- and cannot become a verified pairing without a new signed invitation.
ALTER TABLE invitations ADD COLUMN sender_offer TEXT;
ALTER TABLE invitations ADD COLUMN recipient_offer TEXT;
ALTER TABLE invitations ADD COLUMN sender_confirmation TEXT;
ALTER TABLE invitations ADD COLUMN recipient_confirmation TEXT;
CREATE INDEX invitations_expiry ON invitations (expires_at);

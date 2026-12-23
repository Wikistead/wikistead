-- Runs once via docker-entrypoint-initdb.d as the postgres superuser. Creates the restricted
-- runtime role used by server and collab. In production, create this role through your own
-- role management instead.

CREATE ROLE app WITH
  LOGIN
  PASSWORD 'app'
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOBYPASSRLS
  NOINHERIT;

GRANT CONNECT ON DATABASE app TO app;
GRANT USAGE ON SCHEMA public TO app;

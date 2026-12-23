-- OpenFGA's datastore role for the docker compose stacks. Run by the `openfga-db-role` service before
-- `openfga-migrate` on every `up`: a login-only role (:fga_role) that owns its database (:fga_db) and every
-- object in it. Older volumes were migrated as the superuser, so ownership is handed over here. Idempotent;
-- an existing role's password is never changed. Kubernetes and Helm do the same via ensureOpenFgaRole.
--
-- Variables (psql -v): fga_role, fga_pw, fga_db.

SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT', :'fga_role', :'fga_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'fga_role')
\gexec

SELECT format('ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT', :'fga_role')
  FROM pg_roles
 WHERE rolname = :'fga_role' AND (NOT rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolinherit)
\gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'fga_db', :'fga_role')
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'fga_db')
\gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', :'fga_db', :'fga_role')
  FROM pg_database
 WHERE datname = :'fga_db' AND pg_get_userbyid(datdba) <> :'fga_role'
\gexec

\connect :fga_db

-- Schemas other than a PostgreSQL 15+ `public` (owned by pg_database_owner, which follows the database owner).
SELECT format('ALTER SCHEMA %I OWNER TO %I', n.nspname, :'fga_role')
  FROM pg_namespace n
 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
   AND pg_get_userbyid(n.nspowner) NOT IN (:'fga_role', 'pg_database_owner')
\gexec

-- Tables and views first: re-owning a table carries the sequences its columns own (ALTER SEQUENCE refuses those).
SELECT format('ALTER %s %I.%I OWNER TO %I',
              CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
              n.nspname, c.relname, :'fga_role')
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm')
   AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
   AND pg_get_userbyid(c.relowner) <> :'fga_role'
\gexec

SELECT format('ALTER SEQUENCE %I.%I OWNER TO %I', n.nspname, c.relname, :'fga_role')
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'S'
   AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
   AND pg_get_userbyid(c.relowner) <> :'fga_role'
\gexec

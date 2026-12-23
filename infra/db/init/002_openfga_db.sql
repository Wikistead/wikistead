-- Creates a separate `openfga` database so OpenFGA keeps its store and model across restarts.
-- Runs once per fresh volume as the postgres superuser. OpenFGA does not connect as the superuser:
-- the `openfga-db-role` service (infra/db/openfga-role.sql) creates its own role and hands it
-- this database.
CREATE DATABASE openfga;

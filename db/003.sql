-- Geographic SQL functions on PG14 need a trusted path during autovacuum.
DO $$ BEGIN IF EXISTS(SELECT FROM migrations WHERE engine='earthdistance') THEN
 REVOKE CREATE ON SCHEMA public FROM PUBLIC;
 ALTER FUNCTION public.ll_to_earth(float8,float8) SET search_path=pg_catalog,public;
END IF; END $$;
CREATE INDEX job_failures ON jobs(failures) WHERE failures>0;

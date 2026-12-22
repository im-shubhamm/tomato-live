CREATE TABLE zone_pressure(zone text PRIMARY KEY,backlog int NOT NULL,free_slots int NOT NULL,ratio float8 NOT NULL,hot boolean NOT NULL,at timestamptz NOT NULL);
CREATE FUNCTION dispatch_zone(lat float8,lng float8) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT floor(lat*100)::text || '/' || floor(lng*100)::text $$;
CREATE TABLE rider_routes(rider_id uuid PRIMARY KEY REFERENCES actors,stops jsonb NOT NULL,batched boolean NOT NULL,updated_at timestamptz NOT NULL DEFAULT clock_timestamp());

CREATE EXTENSION IF NOT EXISTS postgis;
ALTER TABLE positions ADD COLUMN point geography(Point,4326) GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(lng,lat),4326)::geography) STORED;
CREATE INDEX position_geo ON positions USING gist(point);

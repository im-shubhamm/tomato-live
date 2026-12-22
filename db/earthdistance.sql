CREATE EXTENSION IF NOT EXISTS cube;
CREATE EXTENSION IF NOT EXISTS earthdistance;
CREATE INDEX position_geo ON positions USING gist(ll_to_earth(lat,lng));

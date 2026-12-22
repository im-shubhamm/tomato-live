ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED','DISPATCH_FAILED'));
ALTER TABLE orders ADD COLUMN dispatch_deadline timestamptz;
UPDATE orders SET dispatch_deadline=ready_at + current_setting('tomato.dispatch_seconds')::int * interval '1 second' WHERE status='READY' AND rider_id IS NULL;
UPDATE jobs j SET run_at=least(j.run_at,o.dispatch_deadline) FROM orders o WHERE o.id=j.order_id AND j.token IS NULL;
-- The source query selects existing orders; omit the FK to keep position writes
-- independent of even an exclusive order lock. Workers discard terminal work.
CREATE TABLE location_updates(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id uuid NOT NULL);
CREATE INDEX location_updates_order ON location_updates(order_id);

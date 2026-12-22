ALTER TABLE orders ADD COLUMN dispatch_status text CHECK(dispatch_status='FAILED');
ALTER TABLE history ADD COLUMN dispatch_status text CHECK(dispatch_status='FAILED');

UPDATE orders SET status='READY', dispatch_status='FAILED' WHERE status='DISPATCH_FAILED';
ALTER TABLE orders DROP CONSTRAINT orders_status_check;
ALTER TABLE orders ADD CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'));
ALTER TABLE orders ADD CHECK(dispatch_status IS NULL OR (rider_id IS NULL AND status IN ('READY','CANCELLED')));

UPDATE history SET status='READY', dispatch_status='FAILED' WHERE status='DISPATCH_FAILED';
UPDATE events SET kind='dispatch_failed',
 body=body || '{"status":"READY","dispatch_status":"FAILED"}'::jsonb
 WHERE body->>'status'='DISPATCH_FAILED';

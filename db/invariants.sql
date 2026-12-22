WITH changes AS (
 SELECT *, (reserved OR occupied)::int AS used, lag((reserved OR occupied)::int,1,0) OVER(PARTITION BY rider_id,slot_no ORDER BY id) AS prev FROM capacity_audit
), load AS (
 SELECT rider_id,sum(used-prev) OVER(PARTITION BY rider_id ORDER BY id) AS held FROM changes
)
SELECT 'historical_capacity' AS violation,rider_id AS id FROM load JOIN actors ON actors.id=load.rider_id WHERE held>capacity OR held<0
UNION ALL SELECT 'slot_count',a.id FROM actors a LEFT JOIN slots s ON s.rider_id=a.id WHERE role='rider' GROUP BY a.id HAVING count(s.slot_no)<>a.capacity
UNION ALL SELECT 'double_assignment',order_id FROM assignments GROUP BY order_id HAVING count(*)>1
UNION ALL SELECT 'multiple_pending',order_id FROM offers WHERE state='PENDING' GROUP BY order_id HAVING count(*)>1
UNION ALL SELECT 'late_accept',order_id FROM offers WHERE accepted_at>=expires_at
UNION ALL SELECT 'unpaid_transition',h.order_id FROM history h WHERE status IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') AND NOT EXISTS(SELECT 1 FROM payments p WHERE p.order_id=h.order_id AND p.created_at<=h.at)
UNION ALL SELECT 'missing_reservation',f.order_id FROM offers f LEFT JOIN slots s ON s.offer_id=f.id AND s.rider_id=f.rider_id WHERE f.state='PENDING' AND s.slot_no IS NULL
UNION ALL SELECT 'orphan_hold',s.rider_id FROM slots s JOIN offers f ON f.id=s.offer_id WHERE f.state<>'PENDING' OR f.rider_id<>s.rider_id
UNION ALL SELECT 'occupancy',a.order_id FROM assignments a LEFT JOIN slots s ON s.order_id=a.order_id AND a.rider_id=s.rider_id JOIN orders o ON o.id=a.order_id WHERE (a.released_at IS NULL)<>(s.slot_no IS NOT NULL) OR o.rider_id<>a.rider_id OR (a.released_at IS NULL)<>(o.status IN ('READY','PICKED_UP'))
UNION ALL SELECT 'job_state',o.id FROM orders o LEFT JOIN jobs j ON o.id=j.order_id WHERE (o.status='READY' AND o.dispatch_status IS NULL AND o.rider_id IS NULL)<>(j.order_id IS NOT NULL)
UNION ALL SELECT 'active_assignment_overflow',rider_id FROM (
 SELECT rider_id,sum(delta) OVER(PARTITION BY rider_id ORDER BY at,delta,order_id) AS active
 FROM (SELECT order_id,rider_id,assigned_at AS at,1 AS delta FROM assignments
 UNION ALL SELECT order_id,rider_id,released_at,-1 FROM assignments WHERE released_at IS NOT NULL) boundaries
) active_counts JOIN actors ON actors.id=active_counts.rider_id WHERE active>capacity
UNION ALL SELECT 'accepted_assignment_mismatch',f.order_id FROM offers f LEFT JOIN assignments a ON a.offer_id=f.id AND a.order_id=f.order_id AND a.rider_id=f.rider_id WHERE f.state='ACCEPTED' AND a.offer_id IS NULL

-- {"meta":{"id":"tasks.rows","status":"candidate","source":"local-demo","lastVerified":null,"roles":[],"touches":["demo_task"],"params":{"classId":"id"},"note":"本地模拟按班级核对任务"}}
SELECT id, class_id FROM demo_task WHERE class_id = :classId;

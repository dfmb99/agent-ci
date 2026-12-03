CREATE UNIQUE INDEX webhook_deliveries_payload ON webhook_deliveries (provider, request_hash);

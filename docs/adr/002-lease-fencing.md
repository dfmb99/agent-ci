# 002 Database-clock leases

A claim creates a numbered attempt with a random token stored as a hash. The current attempt, token, active state and database clock govern renewal and completion. Cancellation and completion linearize through the tenant lock. A lost lease may cause repeated external execution. The database accepts at most one completion transition for an attempt. Attempt-specific object keys only become discoverable after a committed manifest.

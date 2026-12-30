-- Apply as migration owner: psql --set=runtime_role=ROLE_NAME --file=db/runtime-grants.sql
-- ROLE_NAME must already be a dedicated non-owner, non-superuser login.
-- C05 and later migrations extend permissions only for their own tables.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT ON schema_migrations,database_identity,businesses,users,memberships,operations,audit_events,outbox_events,recovery_reviews,import_batches,import_mappings TO :"runtime_role";
-- PostgreSQL SELECT ... FOR UPDATE requires UPDATE privilege. Column grants do not grant role changes.
GRANT UPDATE (id) ON businesses,users TO :"runtime_role";
GRANT UPDATE (user_id) ON memberships TO :"runtime_role";
GRANT INSERT ON operations,audit_events,outbox_events,import_batches,import_mappings TO :"runtime_role";
-- C05 authentication/session metadata and permission changes (authorized in server).
GRANT SELECT,INSERT,UPDATE ON auth_challenges,sessions,refresh_tokens,access_requests TO :"runtime_role";
GRANT SELECT,INSERT ON auth_events TO :"runtime_role";
GRANT INSERT ON users,memberships TO :"runtime_role";
GRANT UPDATE(email,display_name) ON users TO :"runtime_role";
GRANT UPDATE(role,active,version) ON memberships TO :"runtime_role";
-- C07: editable catalog plus append-only price history. No stock permission here.
GRANT SELECT,INSERT,UPDATE ON catalog_groups,products,catalog_candidates TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON product_aliases TO :"runtime_role";
GRANT SELECT,INSERT ON product_prices TO :"runtime_role";
-- C08 inventory: immutable openings/lots/entries; versioned balances and bindings.
GRANT SELECT,INSERT,UPDATE ON stock_sources,stock_balances TO :"runtime_role";
GRANT SELECT,INSERT ON locations,lots,inventory_openings,inventory_entries TO :"runtime_role";
GRANT SELECT,INSERT,DELETE ON product_source_bindings TO :"runtime_role";
GRANT SELECT ON inventory_source_totals TO :"runtime_role";
GRANT SELECT,INSERT ON transformations,transformation_inputs,transformation_outputs TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON recipes TO :"runtime_role";
GRANT SELECT,INSERT ON recipe_versions,recipe_ingredients,transformation_recipes TO :"runtime_role";
GRANT SELECT,INSERT ON stock_counts,stock_count_lines,stock_adjustments,stock_movements TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON documents TO :"runtime_role";
GRANT SELECT,INSERT ON document_images TO :"runtime_role";
GRANT SELECT,INSERT ON register_days,checkout_drafts,checkout_sales,checkout_payments,register_entries TO :"runtime_role";
GRANT UPDATE(closed_at,reconciliation) ON register_days TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE(actor_id,lease,expires_at,result,completed_at) ON document_readings TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE(name,name_key,version) ON suppliers TO :"runtime_role";
GRANT SELECT,INSERT ON payable_notes,purchase_lines,supplier_payments TO :"runtime_role";
GRANT SELECT,INSERT ON piece_lots,piece_entries TO :"runtime_role";
GRANT UPDATE(remaining,version,current_condition) ON piece_lots TO :"runtime_role";
GRANT SELECT ON piece_stock_status,piece_stock_detail TO :"runtime_role";
GRANT SELECT ON outstanding_notes TO :"runtime_role";
GRANT SELECT,INSERT ON cash_registers TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON register_assignments TO :"runtime_role";
GRANT SELECT ON register_access TO :"runtime_role";
GRANT SELECT(business_id,profile) ON hc_profiles TO :"runtime_role";

/**
 * Checks the live database against what the app expects: every table in the
 * drizzle schema, the columns added by the feature migrations, and the
 * functions the front end calls.
 */
const postgres = require("postgres").default;

const sql = postgres(process.env.DB_URL, { max: 1 });

const EXPECTED_TABLES = [
  "admin_backups",
  "app_settings",
  "attendance",
  "audit_logs",
  "branches",
  "customers",
  "daily_cash_records",
  "device_warranties",
  "due_follow_ups",
  "due_reminder_attempts",
  "due_reminder_consent_events",
  "due_reminder_preferences",
  "due_reminders",
  "employee_payroll",
  "employees",
  "expenses",
  "finance_cases",
  "finance_partner_ledger",
  "finance_partners",
  "installment_plans",
  "installments",
  "inventory_items",
  "inventory_movements",
  "offline_ops",
  "products",
  "profiles",
  "purchase_items",
  "purchase_order_items",
  "purchase_order_receipt_items",
  "purchase_order_receipts",
  "purchase_orders",
  "purchase_payments",
  "purchases",
  "sale_items",
  "sales",
  "service_case_events",
  "service_cases",
  "stock_transfers",
  "suppliers",
  "transactions",
  "transfer_items",
  "user_roles",
];

const EXPECTED_COLUMNS = [
  ["transactions", "method"],
  ["finance_cases", "payer_name"],
  ["sales", "down_payment_discount"],
  ["products", "min_stock"],
  ["products", "branch_id"],
  ["products", "warranty_months"],
  ["user_roles", "extra_menus"],
  ["customers", "notes"],
  ["app_settings", "default_print_lang"],
  ["app_settings", "allow_staff_product_creation"],
  ["app_settings", "allow_staff_purchasing"],
  ["expenses", "voucher_no"],
  ["expenses", "bill_no"],
  ["expenses", "approved_at"],
  ["inventory_movements", "movement_type"],
  ["inventory_movements", "qty"],
  ["daily_cash_records", "opening_cash"],
  ["daily_cash_records", "counted_cash"],
  ["inventory_movements", "seq"],
  ["purchase_orders", "status"],
  ["purchase_orders", "submitted_by"],
  ["purchase_orders", "approved_by"],
  ["purchase_orders", "cancel_reason"],
  ["purchase_order_items", "ordered_qty"],
  ["purchase_order_items", "received_qty"],
  ["purchase_order_items", "received_cost_total"],
  ["purchase_order_receipts", "variance_reason"],
  ["purchase_order_receipt_items", "quoted_cost"],
  ["purchase_order_receipt_items", "received_cost"],
  ["due_reminder_preferences", "preferred_channel"],
  ["due_reminder_preferences", "sms_consent"],
  ["due_reminder_consent_events", "consent_source"],
  ["due_reminders", "event_type"],
  ["due_reminders", "attempt_count"],
  ["due_reminder_attempts", "error_code"],
  ["due_follow_ups", "outcome"],
];

// The ledger, the vouchers and the offline replay all hang off triggers; a
// migration that landed half-way leaves the books silently wrong.
const EXPECTED_TRIGGERS = [
  ["inventory_items", "tr_inventory_record_movement"],
  ["purchase_items", "tr_purchase_items_link_movement"],
  ["sales", "tr_sales_offline_timestamp"],
  ["sales", "tr_sales_offline_actor"],
  ["transactions", "tr_transactions_offline_timestamp"],
  ["transactions", "tr_transactions_offline_actor"],
  ["expenses", "tr_expenses_offline_timestamp"],
  ["expenses", "tr_expenses_offline_actor"],
  ["installment_plans", "trg_guard_partner_financed_installment_plan"],
  ["sale_items", "tr_record_device_warranty"],
];

const METHODS = ["cash", "bank", "bkash", "nagad", "rocket", "card", "cheque", "online"];
const METHOD_CHECKS = [
  "transactions_method_check",
  "sales_payment_method_check",
  "expenses_method_check",
  "purchase_payments_method_check",
  "finance_partner_ledger_method_check",
];
const HEADS = [
  "Shop rent",
  "Electricity bill",
  "Internet bill",
  "Staff salary",
  "Food",
  "Transport",
  "Cleaning",
  "Repair",
  "Marketing",
  "Other",
];

const VALIDATED_CHECKS = [
  ["finance_cases", "chk_finance_cases_amount"],
  ["finance_cases", "chk_finance_cases_commission"],
  ["finance_partners", "chk_finance_partners_comm"],
  ["purchases", "chk_purchases_total"],
  ["purchases", "chk_purchases_returned"],
  ["purchases", "chk_purchases_paid"],
  ["purchase_items", "chk_purchase_items_cost"],
  ["purchase_orders", "purchase_orders_status_check"],
  ["purchase_order_items", "purchase_order_items_ordered_qty_check"],
  ["purchase_order_items", "purchase_order_items_unit_cost_check"],
  ["purchase_order_receipt_items", "purchase_order_receipt_items_quoted_cost_check"],
  ["purchase_order_receipt_items", "purchase_order_receipt_items_received_cost_check"],
  ["branches", "chk_branches_max_discount"],
  ["branches", "chk_branches_expense_limit"],
  ["products", "chk_products_prices"],
  ["products", "products_warranty_months_check"],
  ["sales", "chk_sales_amounts"],
  ["installment_plans", "chk_installment_plans"],
  ["installments", "chk_installments"],
  ["due_reminder_preferences", "due_reminder_preferences_preferred_channel_check"],
  ["due_reminder_consent_events", "due_reminder_consent_events_channel_check"],
  ["due_reminders", "due_reminders_status_check"],
  ["due_reminders", "due_reminders_event_type_check"],
  ["due_reminder_attempts", "due_reminder_attempts_status_check"],
  ["due_follow_ups", "due_follow_ups_outcome_check"],
  ["employees", "chk_employees_salary"],
];

const INTERNAL_FUNCTIONS = [
  "set_offline_replay",
  "clear_offline_replay",
  "create_purchase_unplanned",
  "inventory_movement_context",
  "take_inventory_movement_context",
  "pay_installment",
  "replace_purchase_order_items",
  "ensure_branch_product",
  "create_admin_backup_with_service",
  "create_admin_backup_with_due_reminders",
  "restore_admin_payload_with_purchase_orders",
  "restore_admin_payload_with_due_reminders",
  "enqueue_due_reminders",
  "claim_due_reminders",
  "complete_due_reminder",
];

const MANAGED_TABLES = [
  ["branches", "read branches"],
  ["products", "read products"],
  ["finance_partners", "read partners"],
  ["inventory_items", "read items"],
];

const EXPECTED_FUNCTIONS = [
  "create_admin_backup",
  "restore_admin_payload",
  "restore_admin_backup",
  "reset_admin_data",
  "can_staff_create_product",
  "can_access_product",
  "ensure_branch_product",
  "can_staff_purchase",
  "create_sale",
  "create_partner_financed_sale",
  "create_transfer",
  "receive_transfer",
  "pay_installment",
  "admin_set_user",
  "admin_set_user_menu_access",
  "admin_revoke_user_access",
  "apply_offline_op",
  "handle_new_user",
  "settle_finance",
  "return_sale",
  "add_manual_income",
  "reverse_manual_transaction",
  "partner_payment",
  "create_finance_case",
  "run_payroll",
  "transactions_fill_method",
  "has_role",
  "is_hq",
  "can_write_hq",
  "user_branch",
  "can_access_branch",
  "can_operate_branch",
  "can_approve_branch",
  "stock_on_hand",
  "low_stock_products",
  "kisti_ageing",
  "customer_dues",
  "daily_cash_reconciliation",
  "save_daily_cash_opening",
  "record_hq_deposit",
  "stock_reconciliation",
  "stock_imei_ledger",
  "adjust_inventory",
  "inventory_movement_context",
  "take_inventory_movement_context",
  "inventory_record_movement",
  "link_purchase_movement",
  "submit_expense",
  "decide_expense",
  "mark_inventory_damaged",
  "restore_damaged_inventory",
  "set_offline_replay",
  "clear_offline_replay",
  "apply_offline_timestamp",
  "apply_offline_actor",
  "audit_branch_change",
  "create_purchase",
  "create_purchase_order",
  "update_purchase_order",
  "submit_purchase_order",
  "approve_purchase_order",
  "cancel_purchase_order",
  "receive_purchase_order",
  "pay_supplier",
  "return_purchase_item",
  "cancel_transfer",
  "update_pending_expense",
  "update_pending_finance_case",
  "cancel_pending_finance_case",
  "lookup_device_warranty",
  "create_service_case",
  "update_service_case",
  "set_due_reminder_preferences",
  "record_installment_follow_up",
  "enqueue_due_reminders",
  "claim_due_reminders",
  "complete_due_reminder",
];

(async () => {
  let bad = 0;

  const tables = await sql`
    select table_name from information_schema.tables
    where table_schema='public' and table_type='BASE TABLE'`;
  const have = new Set(tables.map((r) => r.table_name));
  const missingTables = EXPECTED_TABLES.filter((t) => !have.has(t));
  console.log(`tables: ${have.size} present`);
  if (missingTables.length) {
    bad++;
    console.log("  MISSING TABLES: " + missingTables.join(", "));
  }
  const reminderTables = [
    "due_reminder_preferences",
    "due_reminder_consent_events",
    "due_reminders",
    "due_reminder_attempts",
    "due_follow_ups",
  ];
  if (reminderTables.every((table) => have.has(table))) {
    const reminderGrants = await sql`
      select table_name,
             has_table_privilege('authenticated', 'public.' || table_name, 'SELECT') as can_select,
             has_table_privilege('authenticated', 'public.' || table_name, 'INSERT') as can_insert,
             has_table_privilege('authenticated', 'public.' || table_name, 'UPDATE') as can_update,
             has_table_privilege('authenticated', 'public.' || table_name, 'DELETE') as can_delete,
             has_table_privilege('anon', 'public.' || table_name, 'SELECT') as anon_select
      from unnest(${reminderTables}::text[]) as reminder_tables(table_name)`;
    const badReminderGrants = reminderGrants.filter(
      (grant) =>
        !grant.can_select ||
        grant.can_insert ||
        grant.can_update ||
        grant.can_delete ||
        grant.anon_select,
    );
    if (reminderGrants.length !== reminderTables.length || badReminderGrants.length) {
      bad++;
      console.log("due reminder table grants: unexpected direct access");
      for (const grant of badReminderGrants) {
        console.log(`  ${grant.table_name}: ${JSON.stringify(grant)}`);
      }
    }
  }
  const workerFunctions = ["enqueue_due_reminders", "claim_due_reminders", "complete_due_reminder"];
  const workerGrants = await sql`
    select p.proname,
           has_function_privilege('service_role', p.oid, 'EXECUTE') as worker_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = any(${workerFunctions}::text[])`;
  const badWorkerGrants = workerGrants.filter((grant) => !grant.worker_exec || grant.auth_exec);
  if (workerGrants.length !== workerFunctions.length || badWorkerGrants.length) {
    bad++;
    console.log("due reminder worker RPC grants: unexpected access");
    for (const grant of badWorkerGrants) {
      console.log(`  ${grant.proname}: ${JSON.stringify(grant)}`);
    }
  }

  const cols = await sql`
    select table_name, column_name from information_schema.columns
    where table_schema='public'`;
  const colSet = new Set(cols.map((r) => `${r.table_name}.${r.column_name}`));
  for (const [t, c] of EXPECTED_COLUMNS) {
    if (!colSet.has(`${t}.${c}`)) {
      bad++;
      console.log(`  MISSING COLUMN ${t}.${c}`);
    }
  }

  const fns = await sql`
    select p.proname, p.oid::regprocedure::text as signature,
           p.prorettype = 'trigger'::regtype as is_trigger,
           exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   where a.grantee = 0 and a.privilege_type = 'EXECUTE') as public_exec,
           has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec
    from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.prokind = 'f'`;
  const fnSet = new Set(fns.map((r) => r.proname));
  const missingFn = EXPECTED_FUNCTIONS.filter((f) => !fnSet.has(f));
  console.log(`functions: ${fnSet.size} present`);
  if (missingFn.length) {
    bad++;
    console.log("  MISSING FUNCTIONS: " + missingFn.join(", "));
  }

  const permissionIssues = [];
  for (const fn of fns) {
    if (fn.public_exec) permissionIssues.push(`PUBLIC can execute ${fn.signature}`);
    if (fn.anon_exec) permissionIssues.push(`anon can execute ${fn.signature}`);
    const internal = fn.is_trigger || INTERNAL_FUNCTIONS.includes(fn.proname);
    if (internal && fn.auth_exec) {
      permissionIssues.push(`authenticated can execute internal ${fn.signature}`);
    } else if (!internal && EXPECTED_FUNCTIONS.includes(fn.proname) && !fn.auth_exec) {
      permissionIssues.push(`authenticated cannot execute ${fn.signature}`);
    }
  }
  const [userRoleGrants] = await sql`
    select has_table_privilege('authenticated', 'public.user_roles', 'INSERT') as can_insert,
           has_table_privilege('authenticated', 'public.user_roles', 'UPDATE') as can_update,
           has_table_privilege('authenticated', 'public.user_roles', 'DELETE') as can_delete,
           has_any_column_privilege('authenticated', 'public.user_roles', 'INSERT') as column_insert,
           has_any_column_privilege('authenticated', 'public.user_roles', 'UPDATE') as column_update`;
  if (
    userRoleGrants.can_insert ||
    userRoleGrants.can_update ||
    userRoleGrants.can_delete ||
    userRoleGrants.column_insert ||
    userRoleGrants.column_update
  ) {
    permissionIssues.push(
      "authenticated users must change roles and menu grants only through admin RPCs",
    );
  }
  const triggerFunctions = fns.filter((fn) => fn.is_trigger);
  if (triggerFunctions.length !== 9) {
    permissionIssues.push(`expected 9 trigger functions, found ${triggerFunctions.length}`);
  }
  console.log(`function permissions: ${permissionIssues.length} problem(s)`);
  if (permissionIssues.length) {
    bad++;
    for (const issue of permissionIssues) console.log(`  ${issue}`);
  }

  // apply_offline_op reads as the owner of the queue, so RLS never narrows its
  // customer lookup. A rewrite once dropped both branch guards and every offline
  // sale to a phone held by another showroom turned into a conflict, so the
  // shipped body is checked for them.
  const [replay] = await sql`
    select pg_get_functiondef(p.oid) as body from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname='apply_offline_op' and p.pronargs=6`;
  const replayBody = replay?.body ?? "";
  const lostGuards = [
    "WHERE id = cust AND branch_id = br",
    "AND branch_id = br ORDER BY created_at",
  ].filter((needle) => !replayBody.includes(needle));
  console.log(
    `replay branch guards: ${lostGuards.length ? "MISSING " + lostGuards.join(" | ") : "2/2 in place"}`,
  );
  if (lostGuards.length) bad++;

  const [lowStock] = await sql`
    select pg_get_functiondef(p.oid) as body from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'low_stock_products' and p.pronargs = 1`;
  const lowStockBody = lowStock?.body ?? "";
  const lowStockBranchGuards = [
    "p.branch_id = b",
    "i.product_id = p.id AND i.branch_id = b",
  ].filter((needle) => !lowStockBody.includes(needle));
  console.log(
    `low-stock branch guards: ${
      lowStockBranchGuards.length ? "MISSING " + lowStockBranchGuards.join(" | ") : "2/2 in place"
    }`,
  );
  if (lowStockBranchGuards.length) bad++;

  const [purchase] = await sql`
    select pg_get_functiondef(p.oid) as body from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'create_purchase' and p.pronargs = 7`;
  const purchaseBody = purchase?.body ?? "";
  const purchaseBranchGuards = [
    "p.branch_id = _branch",
    "i.branch_id = _branch",
    "Product is not available for this branch",
  ].filter((needle) => !purchaseBody.includes(needle));
  console.log(
    `purchase product branch guards: ${
      purchaseBranchGuards.length ? "MISSING " + purchaseBranchGuards.join(" | ") : "3/3 in place"
    }`,
  );
  if (purchaseBranchGuards.length) bad++;

  const [receiveTransfer] = await sql`
    select pg_get_functiondef(p.oid) as body from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'receive_transfer' and p.pronargs = 1`;
  const receiveBody = receiveTransfer?.body ?? "";
  const missingTransferGuards = [
    "public.can_operate_branch(auth.uid(), t.to_branch_id)",
    "public.ensure_branch_product(stock.product_id, t.to_branch_id)",
    "SET status = 'in_stock', branch_id = t.to_branch_id, product_id = branch_product",
  ].filter((needle) => !receiveBody.includes(needle));
  console.log(
    `transfer product branch guards: ${
      missingTransferGuards.length ? "MISSING " + missingTransferGuards.join(" | ") : "3/3 in place"
    }`,
  );
  if (missingTransferGuards.length) bad++;

  const purchaseProductIsolation = [
    "public.ensure_branch_product((e->>'product_id')::uuid, _branch)",
  ].filter((needle) => !purchaseBody.includes(needle));
  console.log(
    `purchase product branch isolation: ${
      purchaseProductIsolation.length
        ? "MISSING " + purchaseProductIsolation.join(" | ")
        : "in place"
    }`,
  );
  if (purchaseProductIsolation.length) bad++;

  const [menuAccess] = await sql`
    select pg_get_functiondef(p.oid) as body from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'admin_set_user_menu_access' and p.pronargs = 3`;
  const menuAccessBody = (menuAccess?.body ?? "").toLowerCase();
  const missingMenuAccessGuards = [
    "if not public.can_write_hq(auth.uid()) then",
    "if _menu_key is null or not (_menu_key = any(allowed_menus)) then",
    "update public.user_roles",
  ].filter((needle) => !menuAccessBody.includes(needle));
  console.log(
    `menu assignment guards: ${
      missingMenuAccessGuards.length
        ? "MISSING " + missingMenuAccessGuards.join(" | ")
        : "3/3 in place"
    }`,
  );
  if (missingMenuAccessGuards.length) bad++;

  const noRls = await sql`
    select c.relname from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and not c.relrowsecurity`;
  console.log(
    `tables without RLS: ${noRls.length}` +
      (noRls.length ? " -> " + noRls.map((r) => r.relname).join(", ") : ""),
  );

  if (noRls.length) bad++;

  const policies = await sql`
    select tablename, policyname, permissive, roles, cmd, qual, with_check
    from pg_policies where schemaname = 'public'`;
  const policyIssues = [];
  const uidSelect = /\(\s*SELECT\s+auth\.uid\(\)\s*(?:AS\s+\w+)?\s*\)/gi;
  const normalized = (expr) =>
    (expr ?? "")
      .replace(uidSelect, "auth.uid()")
      .replace(
        /\(\s*SELECT\s+(?:public\.)?can_write_hq\(auth\.uid\(\)\)\s*(?:AS\s+\w+)?\s*\)/gi,
        "can_write_hq(auth.uid())",
      )
      .replace(/public\.|[\s()]/g, "")
      .toLowerCase();
  for (const [table, readPolicy] of MANAGED_TABLES) {
    const rows = policies.filter((p) => p.tablename === table);
    if (rows.length !== 4 || rows.some((p) => p.cmd === "ALL")) {
      policyIssues.push(`${table}: expected SELECT plus separate INSERT/UPDATE/DELETE policies`);
    }
    for (const cmd of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      const matches = rows.filter((p) => p.cmd === cmd);
      const p = matches[0];
      if (
        matches.length !== 1 ||
        p.permissive !== "PERMISSIVE" ||
        p.roles.length !== 1 ||
        p.roles[0] !== "authenticated"
      ) {
        policyIssues.push(`${table}: ${cmd} policy missing, duplicated or changed roles`);
        continue;
      }
      const hq = "can_write_hqauth.uid";
      const read =
        table === "inventory_items"
          ? "can_access_branchauth.uid,branch_id"
          : table === "branches"
            ? "can_access_branchauth.uid,id"
            : table === "products"
              ? "can_access_productauth.uid,id"
              : "true";
      const using = cmd === "INSERT" ? "" : cmd === "SELECT" ? read : hq;
      const check =
        table === "products" && cmd === "INSERT"
          ? ""
          : cmd === "INSERT" || cmd === "UPDATE"
            ? hq
            : "";
      if (table === "products" && cmd === "INSERT") {
        const insertCheck = normalized(p.with_check);
        if (
          !insertCheck.includes("can_write_hqauth.uid") ||
          !insertCheck.includes("can_staff_create_productauth.uid,branch_id")
        ) {
          policyIssues.push(`${table}: INSERT must restrict staff products to their branch`);
        }
        continue;
      }
      if (
        normalized(p.qual) !== using ||
        normalized(p.with_check) !== check ||
        (cmd === "SELECT" && p.policyname !== readPolicy)
      ) {
        policyIssues.push(`${table}: ${cmd} expressions changed`);
      }
    }
  }
  const serviceReadPolicies = [
    ["device_warranties", "read device warranties by branch"],
    ["service_cases", "read service cases by branch"],
    ["service_case_events", "read service events by branch"],
    ["due_reminder_preferences", "read due reminder preferences by branch"],
    ["due_reminder_consent_events", "read due reminder consent by branch"],
    ["due_reminders", "read due reminders by branch"],
    ["due_reminder_attempts", "read due reminder attempts by branch"],
    ["due_follow_ups", "read due follow-ups by branch"],
  ];
  for (const [table, policyName] of serviceReadPolicies) {
    const matches = policies.filter(
      (policy) =>
        policy.tablename === table &&
        policy.policyname === policyName &&
        policy.cmd === "SELECT" &&
        policy.permissive === "PERMISSIVE" &&
        policy.roles.length === 1 &&
        policy.roles[0] === "authenticated" &&
        normalized(policy.qual) === "can_access_branchauth.uid,branch_id" &&
        !policy.with_check,
    );
    if (matches.length !== 1) {
      policyIssues.push(`${table}: branch-scoped SELECT policy missing or changed`);
    }
  }
  const purchaseOrderReadPolicies = [
    ["purchase_orders", "read purchase orders by branch"],
    ["purchase_order_items", "read purchase order items by branch"],
    ["purchase_order_receipts", "read purchase order receipts by branch"],
    ["purchase_order_receipt_items", "read purchase order receipt items by branch"],
  ];
  for (const [table, policyName] of purchaseOrderReadPolicies) {
    const matches = policies.filter(
      (policy) =>
        policy.tablename === table &&
        policy.policyname === policyName &&
        policy.cmd === "SELECT" &&
        policy.permissive === "PERMISSIVE" &&
        policy.roles.length === 1 &&
        policy.roles[0] === "authenticated" &&
        normalized(policy.qual) === "can_access_branchauth.uid,branch_id" &&
        !policy.with_check,
    );
    if (matches.length !== 1) {
      policyIssues.push(`${table}: branch-scoped SELECT policy missing or changed`);
    }
    const [grants] = await sql`
      select has_table_privilege('authenticated', ${`public.${table}`}, 'SELECT') as auth_select,
             has_table_privilege('authenticated', ${`public.${table}`}, 'INSERT, UPDATE, DELETE') as auth_write,
             has_table_privilege('anon', ${`public.${table}`}, 'SELECT') as anon_select`;
    if (!grants.auth_select || grants.auth_write || grants.anon_select) {
      policyIssues.push(`${table}: expected authenticated read-only access`);
    }
    if (policies.some((policy) => policy.tablename === table && policy.cmd !== "SELECT")) {
      policyIssues.push(`${table}: writes must go through security-definer RPCs`);
    }
  }
  for (const p of policies) {
    for (const expr of [p.qual, p.with_check]) {
      if (!expr) continue;
      if (/auth\.uid\(\)/i.test(expr.replace(uidSelect, ""))) {
        policyIssues.push(`${p.tablename}.${p.policyname}: auth.uid() lacks scalar SELECT`);
      }
      if (/\bSELECT\s+(?:public\.)?can_(?:access|operate|approve)_branch\s*\(/i.test(expr)) {
        policyIssues.push(`${p.tablename}.${p.policyname}: branch predicate moved into SELECT`);
      }
    }
  }
  const duplicateReads = await sql`
    select c.relname, r.rolname, count(*)::int as n
    from pg_policy p
    join pg_class c on c.oid = p.polrelid
    join pg_namespace ns on ns.oid = c.relnamespace
    cross join pg_roles r
    where ns.nspname = 'public' and p.polpermissive and p.polcmd in ('r', '*')
      and r.rolname in ('anon', 'authenticated')
      and (0 = any(p.polroles) or exists (
        select 1 from unnest(p.polroles) pr(role_oid)
        where pg_has_role(r.oid, nullif(pr.role_oid, 0), 'USAGE')))
    group by c.relname, r.rolname having count(*) > 1`;
  for (const p of duplicateReads) {
    policyIssues.push(`${p.relname}: ${p.n} permissive SELECT policies for ${p.rolname}`);
  }
  console.log(`RLS policies: ${policyIssues.length} problem(s)`);
  if (policyIssues.length) {
    bad++;
    for (const issue of policyIssues) console.log(`  ${issue}`);
  }

  const grants = await sql`
    select c.relname, v.privilege,
           has_table_privilege('authenticated', c.oid, v.privilege) as allowed,
           case when v.privilege in ('INSERT', 'UPDATE')
             then has_any_column_privilege('authenticated', c.oid, v.privilege)
             else false
           end as column_write
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) v(privilege)
    where n.nspname = 'public'
      and c.relname = any(${MANAGED_TABLES.map(([table]) => table)}::text[])`;
  const changedGrants = grants.filter((g) => {
    const expected = g.relname !== "inventory_items" || ["SELECT", "DELETE"].includes(g.privilege);
    return g.allowed !== expected || (!expected && g.column_write);
  });
  console.log(`managed table grants: ${changedGrants.length} changed; ${grants.length}/16 checked`);
  if (changedGrants.length || grants.length !== 16) {
    bad++;
    for (const g of changedGrants) {
      console.log(
        `  ${g.relname}: ${g.privilege} = ${g.allowed}, column write = ${g.column_write}`,
      );
    }
    const serviceGrants = await sql`
      select table_name,
             has_table_privilege('authenticated', table_name, 'SELECT') as can_select,
             has_table_privilege('authenticated', table_name, 'INSERT') as can_insert,
             has_table_privilege('authenticated', table_name, 'UPDATE') as can_update,
             has_table_privilege('authenticated', table_name, 'DELETE') as can_delete
      from unnest(${["device_warranties", "service_cases", "service_case_events"]}::text[])
        as service_tables(table_name)`;
    const changedServiceGrants = serviceGrants.filter(
      (grant) => !grant.can_select || grant.can_insert || grant.can_update || grant.can_delete,
    );
    if (serviceGrants.length !== 3 || changedServiceGrants.length) {
      bad++;
      console.log("service table grants: unexpected direct access");
      for (const grant of changedServiceGrants) {
        console.log(`  ${grant.table_name}: ${JSON.stringify(grant)}`);
      }
    }
  }

  const trig = await sql`
    select t.tgname from pg_trigger t
    join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace
    where not t.tgisinternal and n.nspname='auth' and c.relname='users'`;
  console.log("auth trigger: " + (trig.map((r) => r.tgname).join(", ") || "none"));
  if (!trig.length) bad++;

  const appTriggers = await sql`
    select n.nspname || '.' || c.relname as table_name, t.tgname
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where not t.tgisinternal and n.nspname = 'public'`;
  const triggerSet = new Set(appTriggers.map((r) => `${r.table_name}#${r.tgname}`));
  const missingTriggers = EXPECTED_TRIGGERS.filter(
    ([table, name]) => !triggerSet.has(`public.${table}#${name}`),
  );
  console.log(`app triggers: ${triggerSet.size} present`);
  if (missingTriggers.length) {
    bad++;
    console.log("  MISSING TRIGGERS: " + missingTriggers.map((x) => x.join(".")).join(", "));
  }

  const constraints = await sql`
    select c.conname, c.convalidated, t.relname as table_name,
           pg_get_constraintdef(c.oid) as def
    from pg_constraint c left join pg_class t on t.oid = c.conrelid
    where c.connamespace = 'public'::regnamespace and c.contype = 'c'`;
  const defs = new Map(constraints.map((r) => [r.conname, r.def]));
  const unvalidated = constraints.filter((c) => !c.convalidated);
  const missingChecks = VALIDATED_CHECKS.filter(([table, name]) => {
    const matches = constraints.filter((c) => c.table_name === table && c.conname === name);
    return matches.length !== 1 || !matches[0].convalidated;
  });
  console.log(
    `validated checks: ${VALIDATED_CHECKS.length - missingChecks.length}/${VALIDATED_CHECKS.length}; unvalidated public checks: ${unvalidated.length}`,
  );
  if (missingChecks.length || unvalidated.length) {
    bad++;
    for (const [table, name] of missingChecks)
      console.log(`  MISSING OR UNVALIDATED ${table}.${name}`);
    for (const c of unvalidated) console.log(`  UNVALIDATED ${c.table_name}.${c.conname}`);
  }

  const badMethods = [];
  for (const name of METHOD_CHECKS) {
    const def = defs.get(name);
    if (!def) badMethods.push(`${name} (missing)`);
    else for (const m of METHODS) if (!def.includes(`'${m}'`)) badMethods.push(`${name}: ${m}`);
  }
  const brokenChecks = new Set(badMethods.map((b) => b.split(":")[0])).size;
  console.log(
    `method checks: ${METHOD_CHECKS.length - brokenChecks}/${METHOD_CHECKS.length} complete`,
  );
  if (badMethods.length) {
    bad++;
    console.log("  MISSING METHODS: " + badMethods.join(", "));
  }

  // The same ten heads as EXPENSE_HEADS in src/lib/expense-heads.ts: a head on
  // the Expenses screen must be a head the constraint allows.
  const headDef = defs.get("expenses_category_check");
  const badHeads = !headDef ? HEADS : HEADS.filter((h) => !headDef.includes(`'${h}'`));
  console.log(`expense heads: ${HEADS.length - badHeads.length}/${HEADS.length} allowed`);
  if (badHeads.length) {
    bad++;
    console.log("  MISSING HEADS: " + badHeads.join(", "));
  }

  const [expenseIndexes] = await sql`
    select to_regclass('public.idx_expenses_branch_date') is null as duplicate_dropped,
           exists (
             select 1 from pg_index i
             join pg_class c on c.oid = i.indexrelid
             join pg_am am on am.oid = c.relam
             where i.indexrelid = to_regclass('public.idx_expenses_date')
               and i.indrelid = 'public.expenses'::regclass
               and i.indisvalid and i.indisready and not i.indisunique
               and i.indnatts = 2 and i.indnkeyatts = 2
               and i.indpred is null and i.indexprs is null and am.amname = 'btree'
               and pg_get_indexdef(i.indexrelid, 1, true) = 'branch_id'
               and pg_get_indexdef(i.indexrelid, 2, true) = 'expense_date'
           ) as equivalent_retained`;
  console.log(
    `expense indexes: duplicate dropped = ${expenseIndexes.duplicate_dropped}, equivalent retained = ${expenseIndexes.equivalent_retained}`,
  );
  if (!expenseIndexes.duplicate_dropped || !expenseIndexes.equivalent_retained) bad++;

  const counts = await sql`
    select (select count(*) from branches) as branches,
           (select count(*) from products) as products,
           (select count(*) from profiles) as profiles`;
  console.log("row counts: " + JSON.stringify(counts[0]));

  await sql.end();
  console.log(bad ? `\n${bad} PROBLEM(S)` : "\nDATABASE READY");
  process.exit(bad ? 1 : 0);
})();

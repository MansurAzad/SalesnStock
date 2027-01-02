export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

type TableDefinition<Row, Insert, Update> = {
  Row: Row;
  Insert: Insert;
  Update: Update;
  Relationships: [];
};

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18";
  };
  public: {
    Tables: {
      admin_backups: {
        Row: {
          checksum: string;
          created_at: string;
          created_by: string | null;
          id: string;
          label: string;
          payload: Json;
          row_count: number;
        };
        Insert: {
          checksum: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          label: string;
          payload: Json;
          row_count?: number;
        };
        Update: {
          checksum?: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          label?: string;
          payload?: Json;
          row_count?: number;
        };
        Relationships: [];
      };
      app_settings: {
        Row: {
          address: string | null;
          allow_staff_product_creation: boolean;
          allow_staff_purchasing: boolean;
          company_name: string;
          default_print_lang: string;
          id: number;
          invoice_footer: string | null;
          logo_url: string | null;
          nightly_email: string | null;
          nightly_email_enabled: boolean;
          nightly_telegram_chat_id: string | null;
          nightly_telegram_enabled: boolean;
          nightly_time: string;
          phone: string | null;
          tagline: string | null;
          updated_at: string;
        };
        Insert: {
          address?: string | null;
          allow_staff_product_creation?: boolean;
          allow_staff_purchasing?: boolean;
          company_name?: string;
          default_print_lang?: string;
          id?: number;
          invoice_footer?: string | null;
          logo_url?: string | null;
          nightly_email?: string | null;
          nightly_email_enabled?: boolean;
          nightly_telegram_chat_id?: string | null;
          nightly_telegram_enabled?: boolean;
          nightly_time?: string;
          phone?: string | null;
          tagline?: string | null;
          updated_at?: string;
        };
        Update: {
          address?: string | null;
          allow_staff_product_creation?: boolean;
          allow_staff_purchasing?: boolean;
          company_name?: string;
          default_print_lang?: string;
          id?: number;
          invoice_footer?: string | null;
          logo_url?: string | null;
          nightly_email?: string | null;
          nightly_email_enabled?: boolean;
          nightly_telegram_chat_id?: string | null;
          nightly_telegram_enabled?: boolean;
          nightly_time?: string;
          phone?: string | null;
          tagline?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      attendance: {
        Row: {
          branch_id: string;
          check_in: string | null;
          check_out: string | null;
          day: string;
          employee_id: string;
          id: string;
          note: string | null;
          status: string;
        };
        Insert: {
          branch_id: string;
          check_in?: string | null;
          check_out?: string | null;
          day?: string;
          employee_id: string;
          id?: string;
          note?: string | null;
          status?: string;
        };
        Update: {
          branch_id?: string;
          check_in?: string | null;
          check_out?: string | null;
          day?: string;
          employee_id?: string;
          id?: string;
          note?: string | null;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "attendance_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "attendance_employee_id_fkey";
            columns: ["employee_id"];
            isOneToOne: false;
            referencedRelation: "employees";
            referencedColumns: ["id"];
          },
        ];
      };
      audit_logs: {
        Row: {
          action: string;
          created_at: string;
          details: Json | null;
          id: string;
          user_id: string | null;
        };
        Insert: {
          action: string;
          created_at?: string;
          details?: Json | null;
          id?: string;
          user_id?: string | null;
        };
        Update: {
          action?: string;
          created_at?: string;
          details?: Json | null;
          id?: string;
          user_id?: string | null;
        };
        Relationships: [];
      };
      branches: {
        Row: {
          active: boolean;
          address: string | null;
          brand: string | null;
          code: string;
          created_at: string;
          expense_limit: number;
          id: string;
          is_dealer_house: boolean;
          max_discount_pct: number;
          name: string;
          phone: string | null;
        };
        Insert: {
          active?: boolean;
          address?: string | null;
          brand?: string | null;
          code: string;
          created_at?: string;
          expense_limit?: number;
          id?: string;
          is_dealer_house?: boolean;
          max_discount_pct?: number;
          name: string;
          phone?: string | null;
        };
        Update: {
          active?: boolean;
          address?: string | null;
          brand?: string | null;
          code?: string;
          created_at?: string;
          expense_limit?: number;
          id?: string;
          is_dealer_house?: boolean;
          max_discount_pct?: number;
          name?: string;
          phone?: string | null;
        };
        Relationships: [];
      };
      customers: {
        Row: {
          address: string | null;
          branch_id: string;
          created_at: string;
          id: string;
          name: string;
          nid: string | null;
          notes: string | null;
          phone: string;
        };
        Insert: {
          address?: string | null;
          branch_id: string;
          created_at?: string;
          id?: string;
          name: string;
          nid?: string | null;
          notes?: string | null;
          phone: string;
        };
        Update: {
          address?: string | null;
          branch_id?: string;
          created_at?: string;
          id?: string;
          name?: string;
          nid?: string | null;
          notes?: string | null;
          phone?: string;
        };
        Relationships: [
          {
            foreignKeyName: "customers_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      daily_cash_records: {
        Row: {
          branch_id: string;
          counted_cash: number | null;
          created_at: string;
          created_by: string | null;
          day: string;
          note: string | null;
          opening_cash: number;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          branch_id: string;
          counted_cash?: number | null;
          created_at?: string;
          created_by?: string | null;
          day: string;
          note?: string | null;
          opening_cash?: number;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          branch_id?: string;
          counted_cash?: number | null;
          created_at?: string;
          created_by?: string | null;
          day?: string;
          note?: string | null;
          opening_cash?: number;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "daily_cash_records_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      device_warranties: {
        Row: {
          branch_id: string;
          created_at: string;
          customer_id: string | null;
          id: string;
          item_id: string;
          sale_id: string;
          warranty_end: string | null;
          warranty_months: number;
          warranty_start: string;
        };
        Insert: {
          branch_id: string;
          created_at?: string;
          customer_id?: string | null;
          id?: string;
          item_id: string;
          sale_id: string;
          warranty_end?: string | null;
          warranty_months: number;
          warranty_start: string;
        };
        Update: {
          branch_id?: string;
          created_at?: string;
          customer_id?: string | null;
          id?: string;
          item_id?: string;
          sale_id?: string;
          warranty_end?: string | null;
          warranty_months?: number;
          warranty_start?: string;
        };
        Relationships: [
          {
            foreignKeyName: "device_warranties_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "device_warranties_customer_id_fkey";
            columns: ["customer_id"];
            isOneToOne: false;
            referencedRelation: "customers";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "device_warranties_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "inventory_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "device_warranties_sale_id_fkey";
            columns: ["sale_id"];
            isOneToOne: false;
            referencedRelation: "sales";
            referencedColumns: ["id"];
          },
        ];
      };
      service_cases: {
        Row: {
          branch_id: string;
          case_type: string;
          claim_decision: string;
          contact_name: string;
          contact_phone: string;
          created_at: string;
          created_by: string;
          customer_id: string | null;
          diagnosis: string | null;
          expected_return_date: string | null;
          handed_over_at: string | null;
          handed_over_by: string | null;
          handed_over_phone: string | null;
          handed_over_to: string | null;
          id: string;
          imei: string;
          invoice_no: string;
          issue: string;
          item_id: string;
          product_label: string;
          resolution: string | null;
          sale_date: string;
          sale_id: string;
          status: string;
          updated_at: string;
          updated_by: string;
          warranty_end: string | null;
          warranty_id: string | null;
          warranty_months: number | null;
          warranty_recorded: boolean;
          warranty_start: string | null;
        };
        Insert: {
          branch_id: string;
          case_type: string;
          claim_decision?: string;
          contact_name: string;
          contact_phone: string;
          created_at?: string;
          created_by?: string;
          customer_id?: string | null;
          diagnosis?: string | null;
          expected_return_date?: string | null;
          handed_over_at?: string | null;
          handed_over_by?: string | null;
          handed_over_phone?: string | null;
          handed_over_to?: string | null;
          id?: string;
          imei: string;
          invoice_no: string;
          issue: string;
          item_id: string;
          product_label: string;
          resolution?: string | null;
          sale_date: string;
          sale_id: string;
          status?: string;
          updated_at?: string;
          updated_by?: string;
          warranty_end?: string | null;
          warranty_id?: string | null;
          warranty_months?: number | null;
          warranty_recorded?: boolean;
          warranty_start?: string | null;
        };
        Update: {
          branch_id?: string;
          case_type?: string;
          claim_decision?: string;
          contact_name?: string;
          contact_phone?: string;
          created_at?: string;
          created_by?: string;
          customer_id?: string | null;
          diagnosis?: string | null;
          expected_return_date?: string | null;
          handed_over_at?: string | null;
          handed_over_by?: string | null;
          handed_over_phone?: string | null;
          handed_over_to?: string | null;
          id?: string;
          imei?: string;
          invoice_no?: string;
          issue?: string;
          item_id?: string;
          product_label?: string;
          resolution?: string | null;
          sale_date?: string;
          sale_id?: string;
          status?: string;
          updated_at?: string;
          updated_by?: string;
          warranty_end?: string | null;
          warranty_id?: string | null;
          warranty_months?: number | null;
          warranty_recorded?: boolean;
          warranty_start?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "service_cases_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "service_cases_customer_id_fkey";
            columns: ["customer_id"];
            isOneToOne: false;
            referencedRelation: "customers";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "service_cases_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "inventory_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "service_cases_sale_id_fkey";
            columns: ["sale_id"];
            isOneToOne: false;
            referencedRelation: "sales";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "service_cases_warranty_id_fkey";
            columns: ["warranty_id"];
            isOneToOne: false;
            referencedRelation: "device_warranties";
            referencedColumns: ["id"];
          },
        ];
      };
      service_case_events: {
        Row: {
          branch_id: string;
          case_id: string;
          claim_decision_from: string | null;
          claim_decision_to: string;
          created_at: string;
          created_by: string;
          diagnosis: string | null;
          event_type: string;
          handover_phone: string | null;
          handover_to: string | null;
          id: string;
          note: string | null;
          resolution: string | null;
          status_from: string | null;
          status_to: string;
        };
        Insert: {
          branch_id: string;
          case_id: string;
          claim_decision_from?: string | null;
          claim_decision_to: string;
          created_at?: string;
          created_by?: string;
          diagnosis?: string | null;
          event_type: string;
          handover_phone?: string | null;
          handover_to?: string | null;
          id?: string;
          note?: string | null;
          resolution?: string | null;
          status_from?: string | null;
          status_to: string;
        };
        Update: {
          branch_id?: string;
          case_id?: string;
          claim_decision_from?: string | null;
          claim_decision_to?: string;
          created_at?: string;
          created_by?: string;
          diagnosis?: string | null;
          event_type?: string;
          handover_phone?: string | null;
          handover_to?: string | null;
          id?: string;
          note?: string | null;
          resolution?: string | null;
          status_from?: string | null;
          status_to?: string;
        };
        Relationships: [
          {
            foreignKeyName: "service_case_events_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "service_case_events_case_id_fkey";
            columns: ["case_id"];
            isOneToOne: false;
            referencedRelation: "service_cases";
            referencedColumns: ["id"];
          },
        ];
      };
      employees: {
        Row: {
          active: boolean;
          branch_id: string;
          created_at: string;
          designation: string | null;
          id: string;
          joined_on: string | null;
          name: string;
          phone: string | null;
          salary: number;
        };
        Insert: {
          active?: boolean;
          branch_id: string;
          created_at?: string;
          designation?: string | null;
          id?: string;
          joined_on?: string | null;
          name: string;
          phone?: string | null;
          salary?: number;
        };
        Update: {
          active?: boolean;
          branch_id?: string;
          created_at?: string;
          designation?: string | null;
          id?: string;
          joined_on?: string | null;
          name?: string;
          phone?: string | null;
          salary?: number;
        };
        Relationships: [
          {
            foreignKeyName: "employees_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      employee_payroll: {
        Row: {
          amount: number;
          branch_id: string;
          created_at: string;
          created_by: string | null;
          employee_id: string;
          id: string;
          note: string | null;
          paid_at: string;
          period: string;
        };
        Insert: {
          amount?: number;
          branch_id: string;
          created_at?: string;
          created_by?: string | null;
          employee_id: string;
          id?: string;
          note?: string | null;
          paid_at?: string;
          period: string;
        };
        Update: {
          amount?: number;
          branch_id?: string;
          created_at?: string;
          created_by?: string | null;
          employee_id?: string;
          id?: string;
          note?: string | null;
          paid_at?: string;
          period?: string;
        };
        Relationships: [
          {
            foreignKeyName: "employee_payroll_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "employee_payroll_employee_id_fkey";
            columns: ["employee_id"];
            isOneToOne: false;
            referencedRelation: "employees";
            referencedColumns: ["id"];
          },
        ];
      };
      expenses: {
        Row: {
          amount: number;
          approved_at: string | null;
          approved_by: string | null;
          attachment_url: string | null;
          bill_no: string | null;
          branch_id: string;
          category: string;
          created_at: string;
          created_by: string | null;
          expense_date: string;
          id: string;
          method: string;
          note: string | null;
          status: string;
          voucher_no: string | null;
        };
        Insert: {
          amount: number;
          approved_at?: string | null;
          approved_by?: string | null;
          attachment_url?: string | null;
          bill_no?: string | null;
          branch_id: string;
          category: string;
          created_at?: string;
          created_by?: string | null;
          expense_date?: string;
          id?: string;
          method?: string;
          note?: string | null;
          status?: string;
          voucher_no?: string | null;
        };
        Update: {
          amount?: number;
          approved_at?: string | null;
          approved_by?: string | null;
          attachment_url?: string | null;
          bill_no?: string | null;
          branch_id?: string;
          category?: string;
          created_at?: string;
          created_by?: string | null;
          expense_date?: string;
          id?: string;
          method?: string;
          note?: string | null;
          status?: string;
          voucher_no?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "expenses_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      finance_cases: {
        Row: {
          amount: number;
          branch_id: string;
          commission: number;
          created_at: string;
          created_by: string | null;
          customer_name: string;
          customer_phone: string | null;
          id: string;
          note: string | null;
          payer_name: string | null;
          partner_id: string;
          ref_no: string | null;
          sale_id: string | null;
          settled_at: string | null;
          status: string;
        };
        Insert: {
          amount: number;
          branch_id: string;
          commission?: number;
          created_at?: string;
          created_by?: string | null;
          customer_name: string;
          customer_phone?: string | null;
          id?: string;
          note?: string | null;
          payer_name?: string | null;
          partner_id: string;
          ref_no?: string | null;
          sale_id?: string | null;
          settled_at?: string | null;
          status?: string;
        };
        Update: {
          amount?: number;
          branch_id?: string;
          commission?: number;
          created_at?: string;
          created_by?: string | null;
          customer_name?: string;
          customer_phone?: string | null;
          id?: string;
          note?: string | null;
          partner_id?: string;
          ref_no?: string | null;
          sale_id?: string | null;
          settled_at?: string | null;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "finance_cases_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "finance_cases_partner_id_fkey";
            columns: ["partner_id"];
            isOneToOne: false;
            referencedRelation: "finance_partners";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "finance_cases_sale_id_fkey";
            columns: ["sale_id"];
            isOneToOne: false;
            referencedRelation: "sales";
            referencedColumns: ["id"];
          },
        ];
      };
      finance_partner_ledger: {
        Row: {
          amount: number;
          branch_id: string;
          case_id: string | null;
          created_at: string;
          created_by: string | null;
          id: string;
          kind: string;
          method: string;
          note: string | null;
          partner_id: string;
        };
        Insert: {
          amount: number;
          branch_id: string;
          case_id?: string | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          kind: string;
          method?: string;
          note?: string | null;
          partner_id: string;
        };
        Update: {
          amount?: number;
          branch_id?: string;
          case_id?: string | null;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          kind?: string;
          method?: string;
          note?: string | null;
          partner_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "finance_partner_ledger_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "finance_partner_ledger_case_id_fkey";
            columns: ["case_id"];
            isOneToOne: false;
            referencedRelation: "finance_cases";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "finance_partner_ledger_partner_id_fkey";
            columns: ["partner_id"];
            isOneToOne: false;
            referencedRelation: "finance_partners";
            referencedColumns: ["id"];
          },
        ];
      };
      finance_partners: {
        Row: {
          active: boolean;
          commission_pct: number;
          contact: string | null;
          created_at: string;
          id: string;
          name: string;
        };
        Insert: {
          active?: boolean;
          commission_pct?: number;
          contact?: string | null;
          created_at?: string;
          id?: string;
          name: string;
        };
        Update: {
          active?: boolean;
          commission_pct?: number;
          contact?: string | null;
          created_at?: string;
          id?: string;
          name?: string;
        };
        Relationships: [];
      };
      installment_plans: {
        Row: {
          branch_id: string;
          created_at: string;
          customer_id: string;
          down_payment: number;
          financed_amount: number;
          id: string;
          monthly_amount: number;
          months: number;
          sale_id: string;
          status: string;
        };
        Insert: {
          branch_id: string;
          created_at?: string;
          customer_id: string;
          down_payment?: number;
          financed_amount: number;
          id?: string;
          monthly_amount: number;
          months: number;
          sale_id: string;
          status?: string;
        };
        Update: {
          branch_id?: string;
          created_at?: string;
          customer_id?: string;
          down_payment?: number;
          financed_amount?: number;
          id?: string;
          monthly_amount?: number;
          months?: number;
          sale_id?: string;
          status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "installment_plans_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "installment_plans_customer_id_fkey";
            columns: ["customer_id"];
            isOneToOne: false;
            referencedRelation: "customers";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "installment_plans_sale_id_fkey";
            columns: ["sale_id"];
            isOneToOne: false;
            referencedRelation: "sales";
            referencedColumns: ["id"];
          },
        ];
      };
      installments: {
        Row: {
          amount: number;
          branch_id: string;
          cancelled: boolean;
          due_date: string;
          id: string;
          paid_amount: number;
          paid_at: string | null;
          plan_id: string;
          seq: number;
        };
        Insert: {
          amount: number;
          branch_id: string;
          cancelled?: boolean;
          due_date: string;
          id?: string;
          paid_amount?: number;
          paid_at?: string | null;
          plan_id: string;
          seq: number;
        };
        Update: {
          amount?: number;
          branch_id?: string;
          cancelled?: boolean;
          due_date?: string;
          id?: string;
          paid_amount?: number;
          paid_at?: string | null;
          plan_id?: string;
          seq?: number;
        };
        Relationships: [
          {
            foreignKeyName: "installments_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "installments_plan_id_fkey";
            columns: ["plan_id"];
            isOneToOne: false;
            referencedRelation: "installment_plans";
            referencedColumns: ["id"];
          },
        ];
      };
      inventory_items: {
        Row: {
          branch_id: string;
          created_at: string;
          id: string;
          imei: string;
          imei2: string | null;
          product_id: string;
          purchase_price: number;
          status: string;
          supplier: string | null;
        };
        Insert: {
          branch_id: string;
          created_at?: string;
          id?: string;
          imei: string;
          imei2?: string | null;
          product_id: string;
          purchase_price?: number;
          status?: string;
          supplier?: string | null;
        };
        Update: {
          branch_id?: string;
          created_at?: string;
          id?: string;
          imei?: string;
          imei2?: string | null;
          product_id?: string;
          purchase_price?: number;
          status?: string;
          supplier?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "inventory_items_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "inventory_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ];
      };
      inventory_movements: {
        Row: {
          branch_id: string;
          created_by: string | null;
          id: string;
          imei: string;
          item_id: string;
          movement_type: string;
          moved_at: string;
          product_id: string;
          qty: number;
          reason: string | null;
          ref_id: string | null;
          ref_type: string | null;
          source: string;
          voucher_no: string | null;
        };
        Insert: {
          branch_id: string;
          created_by?: string | null;
          id?: string;
          imei: string;
          item_id: string;
          movement_type: string;
          moved_at?: string;
          product_id: string;
          qty: number;
          reason?: string | null;
          ref_id?: string | null;
          ref_type?: string | null;
          source?: string;
          voucher_no?: string | null;
        };
        Update: {
          branch_id?: string;
          created_by?: string | null;
          id?: string;
          imei?: string;
          item_id?: string;
          movement_type?: string;
          moved_at?: string;
          product_id?: string;
          qty?: number;
          reason?: string | null;
          ref_id?: string | null;
          ref_type?: string | null;
          source?: string;
          voucher_no?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "inventory_movements_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "inventory_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "inventory_movements_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "inventory_movements_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      offline_ops: {
        Row: {
          branch_id: string | null;
          client_ref: string;
          device: string | null;
          error: string | null;
          kind: string;
          payload: Json;
          queued_at: string;
          resolved: boolean;
          resolved_by: string | null;
          result: Json | null;
          status: string;
          synced_at: string;
          user_id: string;
        };
        Insert: {
          branch_id?: string | null;
          client_ref: string;
          device?: string | null;
          error?: string | null;
          kind: string;
          payload: Json;
          queued_at: string;
          resolved?: boolean;
          resolved_by?: string | null;
          result?: Json | null;
          status: string;
          synced_at?: string;
          user_id?: string;
        };
        Update: {
          branch_id?: string | null;
          client_ref?: string;
          device?: string | null;
          error?: string | null;
          kind?: string;
          payload?: Json;
          queued_at?: string;
          resolved?: boolean;
          resolved_by?: string | null;
          result?: Json | null;
          status?: string;
          synced_at?: string;
          user_id?: string;
        };
        Relationships: [];
      };
      products: {
        Row: {
          brand: string;
          branch_id: string | null;
          created_at: string;
          id: string;
          kind: string;
          min_stock: number;
          model: string;
          purchase_price: number;
          sale_price: number;
          tracking_mode: string;
          variant: string | null;
          warranty_months: number;
        };
        Insert: {
          brand: string;
          branch_id?: string | null;
          created_at?: string;
          id?: string;
          kind?: string;
          min_stock?: number;
          model: string;
          purchase_price?: number;
          sale_price?: number;
          tracking_mode?: string;
          variant?: string | null;
          warranty_months?: number;
        };
        Update: {
          brand?: string;
          branch_id?: string | null;
          created_at?: string;
          id?: string;
          kind?: string;
          min_stock?: number;
          model?: string;
          purchase_price?: number;
          sale_price?: number;
          tracking_mode?: string;
          variant?: string | null;
          warranty_months?: number;
        };
        Relationships: [
          {
            foreignKeyName: "products_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      profiles: {
        Row: {
          branch_id: string | null;
          created_at: string;
          email: string | null;
          full_name: string | null;
          id: string;
          print_lang: string;
        };
        Insert: {
          branch_id?: string | null;
          created_at?: string;
          email?: string | null;
          full_name?: string | null;
          id: string;
          print_lang?: string;
        };
        Update: {
          branch_id?: string | null;
          created_at?: string;
          email?: string | null;
          full_name?: string | null;
          id?: string;
          print_lang?: string;
        };
        Relationships: [
          {
            foreignKeyName: "profiles_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      purchase_order_items: {
        Row: {
          branch_id: string;
          created_at: string;
          id: string;
          ordered_qty: number;
          product_id: string;
          purchase_order_id: string;
          received_cost_total: number;
          received_qty: number;
          unit_cost: number;
        };
        Insert: {
          branch_id: string;
          created_at?: string;
          id?: string;
          ordered_qty: number;
          product_id: string;
          purchase_order_id: string;
          received_cost_total?: number;
          received_qty?: number;
          unit_cost: number;
        };
        Update: {
          branch_id?: string;
          created_at?: string;
          id?: string;
          ordered_qty?: number;
          product_id?: string;
          purchase_order_id?: string;
          received_cost_total?: number;
          received_qty?: number;
          unit_cost?: number;
        };
        Relationships: [
          {
            foreignKeyName: "purchase_order_items_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_items_purchase_order_id_fkey";
            columns: ["purchase_order_id"];
            isOneToOne: false;
            referencedRelation: "purchase_orders";
            referencedColumns: ["id"];
          },
        ];
      };
      purchase_order_receipt_items: {
        Row: {
          branch_id: string;
          id: string;
          purchase_item_id: string;
          purchase_order_item_id: string;
          receipt_id: string;
          quoted_cost: number;
          received_cost: number;
          variance_reason: string | null;
        };
        Insert: {
          branch_id: string;
          id?: string;
          purchase_item_id: string;
          purchase_order_item_id: string;
          receipt_id: string;
          quoted_cost: number;
          received_cost: number;
          variance_reason?: string | null;
        };
        Update: {
          branch_id?: string;
          id?: string;
          purchase_item_id?: string;
          purchase_order_item_id?: string;
          receipt_id?: string;
          quoted_cost?: number;
          received_cost?: number;
          variance_reason?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "purchase_order_receipt_items_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_receipt_items_purchase_item_id_fkey";
            columns: ["purchase_item_id"];
            isOneToOne: true;
            referencedRelation: "purchase_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_receipt_items_purchase_order_item_id_fkey";
            columns: ["purchase_order_item_id"];
            isOneToOne: false;
            referencedRelation: "purchase_order_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_receipt_items_receipt_id_fkey";
            columns: ["receipt_id"];
            isOneToOne: false;
            referencedRelation: "purchase_order_receipts";
            referencedColumns: ["id"];
          },
        ];
      };
      purchase_order_receipts: {
        Row: {
          branch_id: string;
          id: string;
          note: string | null;
          purchase_id: string;
          purchase_order_id: string;
          received_at: string;
          received_by: string;
          variance_reason: string | null;
        };
        Insert: {
          branch_id: string;
          id?: string;
          note?: string | null;
          purchase_id: string;
          purchase_order_id: string;
          received_at?: string;
          received_by?: string;
          variance_reason?: string | null;
        };
        Update: {
          branch_id?: string;
          id?: string;
          note?: string | null;
          purchase_id?: string;
          purchase_order_id?: string;
          received_at?: string;
          received_by?: string;
          variance_reason?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "purchase_order_receipts_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_receipts_purchase_id_fkey";
            columns: ["purchase_id"];
            isOneToOne: true;
            referencedRelation: "purchases";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_order_receipts_purchase_order_id_fkey";
            columns: ["purchase_order_id"];
            isOneToOne: false;
            referencedRelation: "purchase_orders";
            referencedColumns: ["id"];
          },
        ];
      };
      purchase_orders: {
        Row: {
          approval_note: string | null;
          approved_at: string | null;
          approved_by: string | null;
          branch_id: string;
          cancel_reason: string | null;
          cancelled_at: string | null;
          cancelled_by: string | null;
          completed_at: string | null;
          created_at: string;
          created_by: string;
          id: string;
          note: string | null;
          status: string;
          submitted_at: string | null;
          submitted_by: string | null;
          supplier_id: string;
          updated_at: string;
        };
        Insert: {
          approval_note?: string | null;
          approved_at?: string | null;
          approved_by?: string | null;
          branch_id: string;
          cancel_reason?: string | null;
          cancelled_at?: string | null;
          cancelled_by?: string | null;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string;
          id?: string;
          note?: string | null;
          status?: string;
          submitted_at?: string | null;
          submitted_by?: string | null;
          supplier_id: string;
          updated_at?: string;
        };
        Update: {
          approval_note?: string | null;
          approved_at?: string | null;
          approved_by?: string | null;
          branch_id?: string;
          cancel_reason?: string | null;
          cancelled_at?: string | null;
          cancelled_by?: string | null;
          completed_at?: string | null;
          created_at?: string;
          created_by?: string;
          id?: string;
          note?: string | null;
          status?: string;
          submitted_at?: string | null;
          submitted_by?: string | null;
          supplier_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "purchase_orders_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_orders_supplier_id_fkey";
            columns: ["supplier_id"];
            isOneToOne: false;
            referencedRelation: "suppliers";
            referencedColumns: ["id"];
          },
        ];
      };
      purchase_items: {
        Row: {
          cost: number;
          id: string;
          item_id: string | null;
          product_id: string | null;
          qty: number;
          purchase_id: string;
          returned: boolean;
        };
        Insert: {
          cost: number;
          id?: string;
          item_id: string;
          purchase_id: string;
          returned?: boolean;
        };
        Update: {
          cost?: number;
          id?: string;
          item_id?: string;
          purchase_id?: string;
          returned?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "purchase_items_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "inventory_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchase_items_purchase_id_fkey";
            columns: ["purchase_id"];
            isOneToOne: false;
            referencedRelation: "purchases";
            referencedColumns: ["id"];
          },
        ];
      };
      purchase_payments: {
        Row: {
          amount: number;
          created_at: string;
          created_by: string | null;
          id: string;
          method: string;
          purchase_id: string;
        };
        Insert: {
          amount: number;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          method?: string;
          purchase_id: string;
        };
        Update: {
          amount?: number;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          method?: string;
          purchase_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "purchase_payments_purchase_id_fkey";
            columns: ["purchase_id"];
            isOneToOne: false;
            referencedRelation: "purchases";
            referencedColumns: ["id"];
          },
        ];
      };
      purchases: {
        Row: {
          branch_id: string;
          created_at: string;
          created_by: string | null;
          id: string;
          note: string | null;
          paid: number;
          returned: number;
          seq_no: number | null;
          supplier_id: string;
          supplier_invoice: string | null;
          total: number;
        };
        Insert: {
          branch_id: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          note?: string | null;
          paid?: number;
          returned?: number;
          seq_no?: number | null;
          supplier_id: string;
          supplier_invoice?: string | null;
          total?: number;
        };
        Update: {
          branch_id?: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          note?: string | null;
          paid?: number;
          returned?: number;
          seq_no?: number | null;
          supplier_id?: string;
          supplier_invoice?: string | null;
          total?: number;
        };
        Relationships: [
          {
            foreignKeyName: "purchases_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "purchases_supplier_id_fkey";
            columns: ["supplier_id"];
            isOneToOne: false;
            referencedRelation: "suppliers";
            referencedColumns: ["id"];
          },
        ];
      };
      sale_items: {
        Row: {
          id: string;
          item_id: string | null;
          product_id: string | null;
          qty: number;
          unit_cost: number | null;
          commission_type: string | null;
          commission_rate: number | null;
          commission_base: string | null;
          commission_amount: number | null;
          price: number;
          sale_id: string;
        };
        Insert: {
          id?: string;
          item_id: string;
          price: number;
          sale_id: string;
        };
        Update: {
          id?: string;
          item_id?: string;
          price?: number;
          sale_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "sale_items_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "inventory_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sale_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sale_items_sale_id_fkey";
            columns: ["sale_id"];
            isOneToOne: false;
            referencedRelation: "sales";
            referencedColumns: ["id"];
          },
        ];
      };
      sales: {
        Row: {
          branch_id: string;
          created_at: string;
          created_by: string | null;
          customer_id: string | null;
          down_payment_discount: number;
          discount: number;
          discount_approved_by: string | null;
          discount_reason: string | null;
          id: string;
          invoice_no: string;
          paid: number;
          payment_method: string;
          return_reason: string | null;
          returned_at: string | null;
          sale_type: string;
          seq_no: number | null;
          status: string;
          subtotal: number;
          total: number;
        };
        Insert: {
          branch_id: string;
          created_at?: string;
          created_by?: string | null;
          customer_id?: string | null;
          down_payment_discount?: number;
          discount?: number;
          discount_approved_by?: string | null;
          discount_reason?: string | null;
          id?: string;
          invoice_no?: string;
          paid?: number;
          payment_method?: string;
          return_reason?: string | null;
          returned_at?: string | null;
          sale_type?: string;
          seq_no?: number | null;
          status?: string;
          subtotal?: number;
          total?: number;
        };
        Update: {
          branch_id?: string;
          created_at?: string;
          created_by?: string | null;
          customer_id?: string | null;
          down_payment_discount?: number;
          discount?: number;
          discount_approved_by?: string | null;
          discount_reason?: string | null;
          id?: string;
          invoice_no?: string;
          paid?: number;
          payment_method?: string;
          return_reason?: string | null;
          returned_at?: string | null;
          sale_type?: string;
          seq_no?: number | null;
          status?: string;
          subtotal?: number;
          total?: number;
        };
        Relationships: [
          {
            foreignKeyName: "sales_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sales_customer_id_fkey";
            columns: ["customer_id"];
            isOneToOne: false;
            referencedRelation: "customers";
            referencedColumns: ["id"];
          },
        ];
      };
      stock_transfers: {
        Row: {
          created_at: string;
          created_by: string | null;
          from_branch_id: string;
          id: string;
          note: string | null;
          received_at: string | null;
          received_by: string | null;
          status: string;
          to_branch_id: string;
          transfer_no: string;
        };
        Insert: {
          created_at?: string;
          created_by?: string | null;
          from_branch_id: string;
          id?: string;
          note?: string | null;
          received_at?: string | null;
          received_by?: string | null;
          status?: string;
          to_branch_id: string;
          transfer_no?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          from_branch_id?: string;
          id?: string;
          note?: string | null;
          received_at?: string | null;
          received_by?: string | null;
          status?: string;
          to_branch_id?: string;
          transfer_no?: string;
        };
        Relationships: [
          {
            foreignKeyName: "stock_transfers_from_branch_id_fkey";
            columns: ["from_branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "stock_transfers_to_branch_id_fkey";
            columns: ["to_branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      suppliers: {
        Row: {
          address: string | null;
          created_at: string;
          id: string;
          name: string;
          phone: string | null;
        };
        Insert: {
          address?: string | null;
          created_at?: string;
          id?: string;
          name: string;
          phone?: string | null;
        };
        Update: {
          address?: string | null;
          created_at?: string;
          id?: string;
          name?: string;
          phone?: string | null;
        };
        Relationships: [];
      };
      transactions: {
        Row: {
          amount: number;
          branch_id: string;
          category: string;
          created_at: string;
          created_by: string | null;
          id: string;
          kind: string;
          method: string;
          note: string | null;
          ref_id: string | null;
        };
        Insert: {
          amount: number;
          branch_id: string;
          category: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          kind: string;
          method?: string;
          note?: string | null;
          ref_id?: string | null;
        };
        Update: {
          amount?: number;
          branch_id?: string;
          category?: string;
          created_at?: string;
          created_by?: string | null;
          id?: string;
          kind?: string;
          method?: string;
          note?: string | null;
          ref_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "transactions_branch_id_fkey";
            columns: ["branch_id"];
            isOneToOne: false;
            referencedRelation: "branches";
            referencedColumns: ["id"];
          },
        ];
      };
      transfer_items: {
        Row: {
          id: string;
          item_id: string;
          transfer_id: string;
        };
        Insert: {
          id?: string;
          item_id: string;
          transfer_id: string;
        };
        Update: {
          id?: string;
          item_id?: string;
          transfer_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "transfer_items_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "inventory_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "transfer_items_transfer_id_fkey";
            columns: ["transfer_id"];
            isOneToOne: false;
            referencedRelation: "stock_transfers";
            referencedColumns: ["id"];
          },
        ];
      };
      user_roles: {
        Row: {
          extra_menus: string[] | null;
          id: string;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        Insert: {
          extra_menus?: string[] | null;
          id?: string;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        Update: {
          extra_menus?: string[] | null;
          id?: string;
          role?: Database["public"]["Enums"]["app_role"];
          user_id?: string;
        };
        Relationships: [];
      };
      due_reminder_preferences: TableDefinition<
        {
          branch_id: string;
          consent_source: string;
          customer_id: string;
          email_address: string | null;
          email_consent: boolean;
          preferred_channel: string;
          sms_consent: boolean;
          telegram_chat_id: string | null;
          telegram_consent: boolean;
          updated_at: string;
          updated_by: string | null;
        },
        {
          branch_id: string;
          consent_source?: string;
          customer_id: string;
          email_address?: string | null;
          email_consent?: boolean;
          preferred_channel?: string;
          sms_consent?: boolean;
          telegram_chat_id?: string | null;
          telegram_consent?: boolean;
          updated_at?: string;
          updated_by?: string | null;
        },
        {
          branch_id?: string;
          consent_source?: string;
          customer_id?: string;
          email_address?: string | null;
          email_consent?: boolean;
          preferred_channel?: string;
          sms_consent?: boolean;
          telegram_chat_id?: string | null;
          telegram_consent?: boolean;
          updated_at?: string;
          updated_by?: string | null;
        }
      >;
      due_reminder_consent_events: TableDefinition<
        {
          branch_id: string;
          channel: string;
          consent: boolean;
          consent_source: string;
          created_at: string;
          customer_id: string;
          id: string;
          recorded_by: string | null;
        },
        {
          branch_id: string;
          channel: string;
          consent: boolean;
          consent_source: string;
          created_at?: string;
          customer_id: string;
          id?: string;
          recorded_by?: string | null;
        },
        {
          branch_id?: string;
          channel?: string;
          consent?: boolean;
          consent_source?: string;
          created_at?: string;
          customer_id?: string;
          id?: string;
          recorded_by?: string | null;
        }
      >;
      due_reminders: TableDefinition<
        {
          attempt_count: number;
          branch_id: string;
          channel: string;
          created_at: string;
          customer_id: string;
          event_type: string;
          id: string;
          installment_id: string;
          last_error: string | null;
          locked_at: string | null;
          next_attempt_at: string;
          provider_message_id: string | null;
          scheduled_for: string;
          sent_at: string | null;
          status: string;
        },
        {
          attempt_count?: number;
          branch_id: string;
          channel: string;
          created_at?: string;
          customer_id: string;
          event_type: string;
          id?: string;
          installment_id: string;
          last_error?: string | null;
          locked_at?: string | null;
          next_attempt_at?: string;
          provider_message_id?: string | null;
          scheduled_for: string;
          sent_at?: string | null;
          status?: string;
        },
        {
          attempt_count?: number;
          branch_id?: string;
          channel?: string;
          created_at?: string;
          customer_id?: string;
          event_type?: string;
          id?: string;
          installment_id?: string;
          last_error?: string | null;
          locked_at?: string | null;
          next_attempt_at?: string;
          provider_message_id?: string | null;
          scheduled_for?: string;
          sent_at?: string | null;
          status?: string;
        }
      >;
      due_reminder_attempts: TableDefinition<
        {
          attempt_no: number;
          branch_id: string;
          completed_at: string | null;
          error_code: string | null;
          id: string;
          provider_message_id: string | null;
          reminder_id: string;
          started_at: string;
          status: string;
        },
        {
          attempt_no: number;
          branch_id: string;
          completed_at?: string | null;
          error_code?: string | null;
          id?: string;
          provider_message_id?: string | null;
          reminder_id: string;
          started_at?: string;
          status?: string;
        },
        {
          attempt_no?: number;
          branch_id?: string;
          completed_at?: string | null;
          error_code?: string | null;
          id?: string;
          provider_message_id?: string | null;
          reminder_id?: string;
          started_at?: string;
          status?: string;
        }
      >;
      due_follow_ups: TableDefinition<
        {
          branch_id: string;
          contact_channel: string;
          created_at: string;
          created_by: string | null;
          customer_id: string;
          id: string;
          installment_id: string;
          note: string;
          outcome: string;
        },
        {
          branch_id: string;
          contact_channel: string;
          created_at?: string;
          created_by?: string | null;
          customer_id: string;
          id?: string;
          installment_id: string;
          note: string;
          outcome: string;
        },
        {
          branch_id?: string;
          contact_channel?: string;
          created_at?: string;
          created_by?: string | null;
          customer_id?: string;
          id?: string;
          installment_id?: string;
          note?: string;
          outcome?: string;
        }
      >;
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      create_admin_backup: {
        Args: { _label?: string };
        Returns: string;
      };
      can_staff_create_product: {
        Args: { _branch: string; _uid: string };
        Returns: boolean;
      };
      can_access_product: {
        Args: { _product: string; _uid: string };
        Returns: boolean;
      };
      can_staff_purchase: {
        Args: { _branch: string; _uid: string };
        Returns: boolean;
      };
      restore_admin_backup: {
        Args: { _backup_id: string; _confirmation: string };
        Returns: Json;
      };
      restore_admin_payload: {
        Args: { _payload: Json; _confirmation: string };
        Returns: Json;
      };
      set_due_reminder_preferences: {
        Args: {
          _consent_source?: string;
          _customer: string;
          _email_address?: string | null;
          _email_consent: boolean;
          _preferred_channel: string;
          _sms_consent: boolean;
          _telegram_chat_id?: string | null;
          _telegram_consent: boolean;
        };
        Returns: undefined;
      };
      set_nightly_settings: {
        // 0060 (owner role): the owner's ONLY write path — super_admin or
        // owner saves the five nightly_* columns on app_settings id=1.
        Args: {
          _chat_id: string | null;
          _email: string | null;
          _email_enabled: boolean;
          _telegram_enabled: boolean;
          _time: string;
        };
        Returns: undefined;
      };
      record_installment_follow_up: {
        Args: {
          _contact_channel: string;
          _installment: string;
          _note: string;
          _outcome: string;
        };
        Returns: string;
      };
      enqueue_due_reminders: {
        Args: { _as_of?: string; _branch?: string | null };
        Returns: number;
      };
      claim_due_reminders: {
        Args: { _branch?: string | null; _limit?: number };
        Returns: {
          amount_due: number;
          attempt_id: string;
          channel: string;
          due_date: string;
          event_type: string;
          installment_seq: number;
          recipient: string;
          reminder_id: string;
        }[];
      };
      complete_due_reminder: {
        Args: {
          _attempt: string;
          _error_code?: string | null;
          _provider_message_id?: string | null;
          _retryable?: boolean;
          _success: boolean;
        };
        Returns: string;
      };
      lookup_device_warranty: {
        Args: { _imei: string; _branch?: string | null };
        Returns: {
          branch_id: string;
          customer_id: string | null;
          customer_name: string | null;
          customer_phone: string | null;
          invoice_no: string;
          item_id: string;
          imei: string;
          product_label: string;
          sale_date: string;
          sale_id: string;
          warranty_end: string | null;
          warranty_months: number | null;
          warranty_recorded: boolean;
          warranty_start: string | null;
          warranty_status: string;
        }[];
      };
      create_service_case: {
        Args: {
          _imei: string;
          _case_type: string;
          _issue: string;
          _contact_name?: string | null;
          _contact_phone?: string | null;
          _expected_return_date?: string | null;
          _branch?: string | null;
        };
        Returns: string;
      };
      update_service_case: {
        Args: {
          _case: string;
          _next_status: string;
          _claim_decision?: string | null;
          _note?: string | null;
          _diagnosis?: string | null;
          _resolution?: string | null;
          _handover_to?: string | null;
          _handover_phone?: string | null;
        };
        Returns: undefined;
      };
      reset_admin_data: {
        Args: { _scope: string; _confirmation: string };
        Returns: Json;
      };
      add_manual_income: {
        Args: {
          _amount: number;
          _branch: string;
          _category: string;
          _method?: string;
          _note: string;
        };
        Returns: string;
      };
      adjust_inventory: {
        Args: { _direction: string; _item: string; _reason: string };
        Returns: string;
      };
      admin_revoke_user_access: {
        Args: { _user: string };
        Returns: undefined;
      };
      admin_set_user: {
        Args: {
          _branch: string | null;
          _role: Database["public"]["Enums"]["app_role"];
          _user: string;
        };
        Returns: undefined;
      };
      admin_set_user_menu_access: {
        Args: { _allowed: boolean; _menu_key: string; _user: string };
        Returns: undefined;
      };
      apply_offline_op: {
        Args: {
          _actor?: string | null;
          _client_ref: string;
          _device: string;
          _kind: string;
          _payload: Json;
          _queued_at: string;
        };
        Returns: Json;
      };
      cancel_pending_finance_case: {
        Args: { _case: string; _reason: string };
        Returns: undefined;
      };
      cancel_transfer: {
        Args: { _reason: string; _transfer: string };
        Returns: undefined;
      };
      can_access_branch: {
        Args: { _branch: string; _uid: string };
        Returns: boolean;
      };
      can_approve_branch: {
        Args: { _branch: string; _uid: string };
        Returns: boolean;
      };
      can_operate_branch: {
        Args: { _branch: string; _uid: string };
        Returns: boolean;
      };
      can_write_hq: { Args: { _uid: string }; Returns: boolean };
      create_finance_case: {
        Args: {
          _amount: number;
          _branch: string;
          _customer: string;
          _note: string;
          _partner: string;
          _phone: string;
          _ref: string;
          _sale?: string | null;
        };
        Returns: string;
      };
      create_purchase: {
        Args: {
          _branch: string;
          _invoice: string;
          _items: Json;
          _method: string;
          _note: string;
          _paid: number;
          _supplier: string;
        };
        Returns: string;
      };
      create_purchase_order: {
        Args: { _branch: string; _items: Json; _note: string; _supplier: string };
        Returns: string;
      };
      update_purchase_order: {
        Args: { _items: Json; _note: string; _order: string; _supplier: string };
        Returns: undefined;
      };
      submit_purchase_order: {
        Args: { _order: string };
        Returns: undefined;
      };
      approve_purchase_order: {
        Args: { _note?: string | null; _order: string };
        Returns: undefined;
      };
      cancel_purchase_order: {
        Args: { _order: string; _reason: string };
        Returns: undefined;
      };
      receive_purchase_order: {
        Args: {
          _invoice: string;
          _items: Json;
          _method: string;
          _note?: string | null;
          _order: string;
          _paid: number;
          _variance_reason?: string | null;
        };
        Returns: string;
      };
      create_sale: {
        Args: {
          _branch: string;
          _customer: string;
          _discount: number;
          _discount_reason?: string;
          _items: Json;
          _method: string;
          _months: number;
          _paid: number;
          _sale_type: string;
        };
        Returns: string;
      };
      create_partner_financed_sale: {
        Args: {
          _branch: string;
          _customer: string;
          _items: Json;
          _down_payment: number;
          _down_payment_discount: number;
          _method: string;
          _partner: string;
          _payer_name?: string | null;
          _ref?: string | null;
          _discount_reason?: string | null;
        };
        Returns: string;
      };
      create_transfer: {
        Args: { _from: string; _item_ids: string[]; _note: string; _to: string };
        Returns: string;
      };
      decide_expense: {
        Args: { _approve: boolean; _expense: string };
        Returns: undefined;
      };
      delete_inventory_item: {
        Args: { _item: string; _reason: string };
        Returns: undefined;
      };
      delete_product: {
        Args: { _product: string; _reason: string };
        Returns: undefined;
      };
      delete_purchase: {
        Args: {
          _purchase: string;
          _reason: string;
          // 0053 (M-4): force delete of a paid purchase. Optional so
          // the existing 2-arg call shape stays valid.
          _force_paid?: boolean;
        };
        Returns: undefined;
      };
      delete_sale: {
        Args: {
          _reason: string;
          _sale: string;
          // 0053 (M-4): force delete of a paid sale. Optional so the
          // existing 2-arg call shape stays valid.
          _force_paid?: boolean;
        };
        Returns: undefined;
      };
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"];
          _user_id: string;
        };
        Returns: boolean;
      };
      is_hq: { Args: { _uid: string }; Returns: boolean };
      inventory_movement_context: {
        Args: { _reason: string | null; _ref_type: string | null; _voucher: string | null };
        Returns: undefined;
      };
      mark_inventory_damaged: {
        Args: { _item: string; _reason: string };
        Returns: string;
      };
      partner_payment: {
        Args: {
          _amount: number;
          _branch: string;
          _kind: string;
          _method: string;
          _note: string;
          _partner: string;
        };
        Returns: undefined;
      };
      pay_installment: {
        Args: { _amount: number; _inst: string; _method?: string };
        Returns: undefined;
      };
      pay_supplier: {
        Args: { _amount: number; _method: string; _purchase: string };
        Returns: undefined;
      };
      receive_transfer: { Args: { _transfer: string }; Returns: undefined };
      return_purchase_item: {
        Args: { _purchase_item: string };
        Returns: undefined;
      };
      run_payroll: {
        Args: {
          _branch: string;
          _employee_ids: string[];
          _method: string;
          _note: string;
          _period: string;
        };
        Returns: number;
      };
      return_sale: {
        Args: {
          _method: string;
          _reason: string;
          _sale: string;
          // 0047 (H-3): 5-arg overload — all five passed explicitly by
          // sales.tsx. Optional here so the old 3-arg call shape stays
          // valid; a single Args object cannot express two overloads.
          _partner_refund_confirmed?: boolean;
          _partner_refund_method?: string | null;
        };
        Returns: undefined;
      };
      customer_dues: {
        Args: { _branch: string | null };
        Returns: {
          customer_id: string;
          name: string;
          phone: string;
          branch_id: string;
          due_count: number;
          due_amount: number;
          overdue_count: number;
          overdue_amount: number;
          oldest_due_date: string;
        }[];
      };
      daily_cash_reconciliation: {
        Args: { _branch: string | null; _day: string | null };
        Returns: {
          branch_id: string | null;
          day: string;
          opening_cash: number;
          cash_sales: number;
          bank_card_sales: number;
          mfs_sales: number;
          credit_sales: number;
          collections: number;
          cash_collections: number;
          mfs_collections: number;
          other_income: number;
          cash_other_income: number;
          expenses: number;
          cash_expenses: number;
          hq_deposits: number;
          cash_deposits: number;
          closing_cash: number;
          counted_cash: number | null;
          variance: number | null;
          balanced: boolean;
        }[];
      };
      kisti_ageing: {
        Args: { _branch: string | null };
        Returns: { bucket: string; cnt: number; total: number }[];
      };
      low_stock_products: {
        Args: { _branch: string | null };
        Returns: {
          product_id: string;
          brand: string;
          model: string;
          variant: string | null;
          min_stock: number;
          in_stock: number;
          shortage: number;
        }[];
      };
      stock_on_hand: {
        Args: { _branch: string | null };
        Returns: {
          branch_id: string;
          product_id: string;
          brand: string;
          model: string;
          variant: string | null;
          qty: number;
          cost_value: number;
          retail_value: number;
          // 0050 (M-15): damaged + in-transit stock values (cost).
          damaged_qty: number;
          damaged_cost_value: number;
          in_transit_qty: number;
          in_transit_cost_value: number;
        }[];
      };
      stock_imei_ledger: {
        Args: { _branch: string | null; _from: string | null; _to: string | null };
        Returns: {
          branch_id: string;
          imei: string;
          imei2: string | null;
          brand: string;
          model: string;
          variant: string | null;
          movement_type: string;
          qty: number;
          voucher_no: string | null;
          reason: string | null;
          ref_type: string | null;
          ref_id: string | null;
          moved_at: string;
          status: string;
        }[];
      };
      stock_reconciliation: {
        Args: { _branch: string | null; _from: string | null; _to: string | null };
        Returns: {
          branch_id: string;
          product_id: string;
          brand: string;
          model: string;
          variant: string | null;
          opening: number;
          receive: number;
          transfer_in: number;
          transfer_out: number;
          sales: number;
          sales_return: number;
          purchase_return: number;
          damage: number;
          damage_restore: number;
          adjustment: number;
          closing: number;
          on_shelf: number;
          matches: boolean;
        }[];
      };
      restore_damaged_inventory: {
        Args: { _item: string; _reason: string };
        Returns: undefined;
      };
      reverse_manual_transaction: {
        Args: { _reason: string; _transaction: string };
        Returns: undefined;
      };
      reverse_finance_settlement: {
        // 0051 (M-18): unsettle a settled case — case back to pending
        // with offsetting partner-ledger + cash-book rows.
        Args: { _case: string; _reason: string };
        Returns: undefined;
      };
      record_hq_deposit: {
        Args: { _amount: number; _branch: string; _method: string; _note: string };
        Returns: string;
      };
      save_daily_cash_opening: {
        Args: {
          _branch: string;
          _counted: number | null;
          _day: string | null;
          _note: string | null;
          _opening: number | null;
          // 0050 (M-6): 6-arg overload — true only after the user
          // confirms a typed opening that differs from the computed
          // carry-forward. Optional so the old 5-arg call shape stays
          // valid; a single Args object cannot express two overloads.
          _confirmed?: boolean;
        };
        Returns: undefined;
      };
      settle_finance: {
        Args: { _case: string; _method: string; _received: number };
        Returns: undefined;
      };
      take_inventory_movement_context: {
        Args: Record<string, never>;
        Returns: Json;
      };
      submit_expense: {
        Args: {
          _amount: number;
          _attachment: string;
          _bill_no?: string | null;
          _branch: string;
          _category: string;
          _date: string;
          _method: string;
          _note: string;
        };
        Returns: string;
      };
      update_pending_expense: {
        Args: {
          _amount: number;
          _attachment: string;
          _bill_no?: string | null;
          _category: string;
          _date: string;
          _expense: string;
          _method: string;
          _note: string;
        };
        Returns: undefined;
      };
      update_pending_finance_case: {
        Args: {
          _amount: number;
          _case: string;
          _customer_name: string;
          _customer_phone: string | null;
          _note: string | null;
          _partner: string | null;
          _ref_no: string | null;
        };
        Returns: undefined;
      };
      user_branch: { Args: { _uid: string }; Returns: string };
    };
    Enums: {
      app_role:
        | "super_admin"
        | "dealer_admin"
        | "branch_manager"
        | "sales"
        | "accountant"
        | "auditor"
        | "owner";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {
      app_role: [
        "super_admin",
        "dealer_admin",
        "branch_manager",
        "sales",
        "accountant",
        "auditor",
        "owner",
      ],
    },
  },
} as const;

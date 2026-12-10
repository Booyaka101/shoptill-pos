export interface TaxBreakdownRow {
  rate_id: number;
  label: string;
  rate: number;
  net: number;
  tax: number;
  gross: number;
}

export interface FiscalReceiptInfo {
  doc_number: string;
  entry_hash: string;
  copy_number?: number;
  tax_breakdown?: TaxBreakdownRow[];
  qr_data?: string;
}

export interface FiscalLedgerEntry {
  id: number;
  outlet_id: string;
  register_id: string;
  doc_type: string;
  seq_no: number;
  doc_number: string;
  order_id: number;
  refund_id: number | null;
  parent_ledger_id: number | null;
  currency: string;
  gross_total: number;
  tax_total: number;
  tax_breakdown?: TaxBreakdownRow[];
  prev_hash: string;
  entry_hash: string;
  fiscal_status: string;
  cashier_id: number;
  created_at_utc: string;
}

export interface FiscalVerifyResult {
  valid: boolean;
  checked: number;
  broken_id: number | null;
}

export interface ReprintResponse {
  order_id: number;
  copy_number: number;
  doc_number: string;
  entry_hash: string;
  reprinted_at: number;
}

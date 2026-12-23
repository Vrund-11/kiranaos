import { Printer, X } from 'lucide-react';
import { formatDateTimeShort, formatINR, formatQty } from '../lib/format.js';
import type { LocalReceiptRecord } from '../lib/types.js';

export function ReceiptModal({
  receipt,
  onClose,
}: {
  receipt: LocalReceiptRecord | null;
  onClose: () => void;
}) {
  if (!receipt) return null;

  const isOfflinePending = receipt.syncState === 'PENDING_SYNC';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="receipt-modal-title"
    >
      <div className="w-full max-w-md rounded-xl border border-[#334155] bg-[#0E1223] text-[#F8FAFC] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#334155] px-5 py-3.5 no-print">
          <h2 id="receipt-modal-title" className="font-heading text-base font-bold">
            Receipt Preview
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close receipt modal"
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#334155] bg-[#1E293B] hover:bg-[#334155]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5">
          <div className="receipt-print rounded-lg border border-[#334155] bg-white p-4 font-mono text-xs text-black">
            <div className="text-center border-b border-dashed border-slate-400 pb-2">
              <p className="text-sm font-bold uppercase">{receipt.storeName}</p>
              <p className="mt-0.5 text-[11px] text-slate-600 tabular-nums">
                {formatDateTimeShort(receipt.createdAt)}
              </p>
              {receipt.receiptNumber ? (
                <p className="mt-1 font-bold tabular-nums">Receipt: {receipt.receiptNumber}</p>
              ) : (
                <p className="mt-1 rounded bg-amber-100 px-2 py-0.5 font-bold text-amber-900">
                  OFFLINE RECEIPT — Pending Sync ({receipt.commandId ?? receipt.localRef})
                </p>
              )}
              {receipt.customerName && (
                <p className="mt-1 text-[11px]">Customer: {receipt.customerName}</p>
              )}
            </div>

            <table className="mt-2 w-full text-left text-[11px] tabular-nums">
              <thead>
                <tr className="border-b border-slate-300">
                  <th className="py-1">Item</th>
                  <th className="py-1 text-right">Qty</th>
                  <th className="py-1 text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {receipt.items.map((item, idx) => (
                  <tr key={`${item.productId}-${idx}`} className="border-b border-slate-200">
                    <td className="py-1 pr-2">{item.name}</td>
                    <td className="py-1 text-right">
                      {formatQty(item.inputQuantity, item.inputUnit)}
                    </td>
                    <td className="py-1 text-right">{formatINR(item.lineTotalMinor)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="mt-3 space-y-1 border-t border-dashed border-slate-400 pt-2 text-[11px] tabular-nums">
              <div className="flex justify-between">
                <span>Subtotal ({receipt.taxMode})</span>
                <span>{formatINR(receipt.subtotalMinor)}</span>
              </div>
              <div className="flex justify-between">
                <span>Tax</span>
                <span>{formatINR(receipt.taxMinor)}</span>
              </div>
              <div className="flex justify-between text-sm font-bold">
                <span>Total</span>
                <span>{formatINR(receipt.totalAmountMinor)}</span>
              </div>
              <div className="flex justify-between">
                <span>Paid ({receipt.paymentMethod})</span>
                <span>{formatINR(receipt.amountPaidMinor)}</span>
              </div>
              {receipt.amountCreditMinor > 0 && (
                <div className="flex justify-between font-semibold text-red-700">
                  <span>Credit Due</span>
                  <span>{formatINR(receipt.amountCreditMinor)}</span>
                </div>
              )}
            </div>

            <p className="mt-3 text-center text-[10px] text-slate-500">
              {isOfflinePending
                ? 'Estimated total — finalized by server upon sync'
                : 'Thank you for shopping with us'}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[#334155] px-5 py-3.5 no-print">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#334155] bg-[#1E293B] px-4 py-2 text-xs font-semibold text-[#F8FAFC] hover:bg-[#334155]"
          >
            <Printer className="h-4 w-4" />
            Print 80mm Receipt
          </button>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 rounded-lg bg-[#EF4444] px-4 py-2 text-xs font-bold text-black hover:opacity-90"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

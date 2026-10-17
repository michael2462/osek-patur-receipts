import { useEffect, useRef } from "react";
import type { Customer, CustomerMatch } from "../../../shared/api-types";
import { CustomerForm } from "./CustomerForm";

interface NewCustomerDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (customer: Customer) => void;
  onUseExisting?: (match: CustomerMatch) => void;
}

/**
 * Creates a customer without leaving the current page. The customers list uses it now; the
 * new-receipt form (step 5) will open it the same way and select the created customer.
 */
export function NewCustomerDialog({ open, onClose, onCreated, onUseExisting }: NewCustomerDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="dialog dialog-wide"
      onCancel={(e) => (e.preventDefault(), onClose())}
      aria-labelledby="new-customer-title"
    >
      <div className="dialog-header">
        <h2 id="new-customer-title">לקוח חדש</h2>
      </div>
      {/* Remounted on every open so the form starts empty. */}
      {open && <CustomerForm autoFocus onSaved={onCreated} onCancel={onClose} onUseExisting={onUseExisting} />}
    </dialog>
  );
}

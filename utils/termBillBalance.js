const getBillOutstandingBalance = (bill) => {
  if ((bill?.billingMode || bill?.termFeeBillingMode) === 'daily-variable') {
    return 0;
  }

  const totalAmount = Number(bill?.totalAmount) || 0;
  const hasPaymentRows = Array.isArray(bill?.payments) && bill.payments.length > 0;
  const totalPaid = hasPaymentRows
    ? bill.payments.reduce((sum, payment) => sum + (Number(payment?.amount) || 0), 0)
    : Number(bill?.totalPaid) || 0;
  const calculatedBalance = Math.max(0, totalAmount - totalPaid);
  const storedBalance = Number(bill?.balance);

  if (hasPaymentRows) {
    return calculatedBalance;
  }

  if (Number.isFinite(storedBalance) && storedBalance > 0) {
    return Math.max(0, storedBalance);
  }

  return calculatedBalance;
};

module.exports = { getBillOutstandingBalance };

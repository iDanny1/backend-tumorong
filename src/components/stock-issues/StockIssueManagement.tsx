import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, Copy, FileText, Plus, Printer, Search, Trash2, X } from 'lucide-react';
import { api } from '../../lib/api';
import { companyPaymentInfo, money, STOCK_ISSUE_COMPANIES, normalizeStockIssue, stockIssueDisplay, stockIssuePricing, upgradeStockIssue, type SavedStockIssue, type StockIssueData, type StockIssueLine } from '../../lib/stockIssue';
import type { Customer, Order, Product, User, Warehouse } from '../../types';
import { StockIssuePaper } from './StockIssuePaper';
import { StockIssueHistory } from './StockIssueHistory';
import { DocumentTypeSelect, type DocumentType } from './DocumentTypeSelect';
import { QuotationManagement } from '../quotations/QuotationManagement';
import './stock-issues.css';
import { archiveIssueDraft, freshIssue, hasIssueContent, readIssueDrafts, recoverIssueDraft, type IssueDraft } from '../../lib/stockIssueDrafts';
import { warehouseAddress } from '../../lib/warehouse';

type Props = {
  products: Product[]; customers: Customer[]; user: User; orders?: Order[];
  onCustomersChanged?: () => void | Promise<void>; onInventoryChanged?: () => void | Promise<void>;
  warehouseDocument?: { type: 'receipt' | 'stock-issue'; warehouse: Warehouse } | null;
};
const documentName = (type: StockIssueData['documentType']) =>
  type === 'handover' ? 'Biên bản bàn giao' : type === 'receipt' ? 'Phiếu nhập kho' : 'Phiếu xuất kho';
const reasons = { receipt: 'Nhập hàng', 'stock-issue': 'Xuất kho bán hàng', handover: 'Bàn giao hàng hóa' };
const findText = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const blankLine = (): StockIssueLine => ({ productId: '', name: '', sku: '', unit: '', requested: 1, quantity: 1, unitPrice: 0, vatRate: -1, discount: 0, discountType: 'amount' });
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const readableError = (error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  return !message || /failed to fetch|networkerror|load failed/i.test(message)
    ? 'Chưa kết nối được máy chủ. Nội dung phiếu vẫn được giữ; vui lòng thử lại.' : message;
};

function Field({ label, children, wide = false }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return <label className={`issue-field ${wide ? 'issue-wide' : ''}`}><span>{label}</span>{children}</label>;
}

type DisplaySettings = ReturnType<typeof stockIssueDisplay>;
const displayChoices = [
  ['hideVat', 'Ẩn cột VAT'], ['hideVatTotal', 'Ẩn dòng tổng VAT'],
  ['hideDiscount', 'Ẩn cột chiết khấu'], ['hideDiscountTotal', 'Ẩn dòng tổng chiết khấu'],
] as const;

function DisplayOptions({ data, onChange }: { data: StockIssueData; onChange: (settings: DisplaySettings) => void }) {
  const settings = stockIssueDisplay(data);
  return <>{displayChoices.map(([key, label]) =>
    <label key={key}><input type="checkbox" checked={settings[key]}
      onChange={event => onChange({ ...settings, [key]: event.target.checked })} />{label}</label>
  )}</>;
}

export function StockIssueManagement({ products, customers, user, orders = [], onCustomersChanged, onInventoryChanged, warehouseDocument }: Props) {
  const canPost = user.role === 'admin' || user.role === 'warehouse';
  const [fromWarehouse] = useState<StockIssueData | undefined>(() => {
    if (!warehouseDocument) return;
    const { type, warehouse } = warehouseDocument;
    return { ...freshIssue(user.name), documentType: type, reason: reasons[type], warehouseId: warehouse._id,
      warehouseName: warehouse.name, warehouseLocation: warehouseAddress(warehouse), ...(type === 'receipt' && { creditAccount: '', debitAccount: '' }) };
  });
  const draftKey = `stock-issue-draft-v1:${user.username}`;
  const archiveKey = `stock-issue-saved-drafts-v1:${user.username}`;
  const [initial] = useState(() => {
    try {
      const stored = recoverIssueDraft(JSON.parse(localStorage.getItem(draftKey) || 'null'), user.name);
      if (stored) return { ...stored, recovered: true };
    } catch { /* A damaged or disabled browser store must not stop the form. */ }
    return { form: fromWarehouse || freshIssue(user.name), requestId: crypto.randomUUID(), recovered: false };
  });
  const [form, setForm] = useState<StockIssueData>(initial.form);
  const [requestId, setRequestId] = useState(initial.requestId);
  const [drafts, setDrafts] = useState<IssueDraft[]>(() => {
    try { return readIssueDrafts(localStorage, archiveKey, user.name); } catch { return []; }
  });
  const [draftNotice, setDraftNotice] = useState(initial.recovered ? 'Đã mở lại nội dung đang soạn.' : '');
  const [pendingAction, setPendingAction] = useState<{ kind: 'new'; copy?: StockIssueData; draft?: IssueDraft } | { kind: 'delete' } | null>(initial.recovered && fromWarehouse ? { kind: 'new', copy: fromWarehouse } : null);
  const [catalogProducts, setCatalogProducts] = useState(products);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const catalogRequest = useRef(0);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [warehouseError, setWarehouseError] = useState('');
  const [syncStatus, setSyncStatus] = useState<{ state: string; message: string } | null>(null);
  const [storageError, setStorageError] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<SavedStockIssue | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [view, setView] = useState<'form' | 'history'>('form');
  const [editingQuotation, setEditingQuotation] = useState(false);
  const [customerQuery, setCustomerQuery] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [preview, setPreview] = useState<{ data: StockIssueData; record: SavedStockIssue | null } | null>(null);
  const [paperScale, setPaperScale] = useState(() => Math.min(1, (window.innerWidth - 48) / (210 * 96 / 25.4)));
  const documentOnly = form.documentOnly === true;
  const receipt = form.documentType === 'receipt';
  const handover = form.documentType === 'handover';
  const totals = stockIssuePricing(form);
  const selectedCompany = STOCK_ISSUE_COMPANIES.find(company => company.name === form.companyName && (company.name !== '' || form.noCompany));

  useEffect(() => {
    let active = true;
    const refresh = () => api.get('/api/integrations/appsheet/status').then(value => { if (active) setSyncStatus(value); }).catch(() => { if (active) setSyncStatus({ state: 'error', message: 'Chưa kiểm tra được kết nối AppSheet. Bạn vẫn có thể lập và in phiếu.' }); });
    void refresh();
    const timer = setInterval(refresh, 60000);
    return () => { active = false; clearInterval(timer); };
  }, []);

  useEffect(() => {
    const fitPaper = () => setPaperScale(Math.min(1, (window.innerWidth - 48) / (210 * 96 / 25.4)));
    window.addEventListener('resize', fitPaper);
    return () => window.removeEventListener('resize', fitPaper);
  }, []);

  useEffect(() => { setCatalogProducts(products); }, [products]);
  const refreshCatalog = useCallback(async () => {
    const request = ++catalogRequest.current;
    setCatalogLoading(true);
    const [productResult, warehouseResult] = await Promise.allSettled([api.get('/api/products'), api.get('/api/warehouses')]);
    if (catalogRequest.current !== request) return;
    if (productResult.status === 'fulfilled') { setCatalogProducts(productResult.value); setCatalogError(''); }
    else setCatalogError('Chưa tải được sản phẩm mới. Chọn “Tải lại danh mục” để thử lại.');
    if (warehouseResult.status === 'fulfilled') { setWarehouses(warehouseResult.value); setWarehouseError(''); }
    else setWarehouseError('Chưa tải được danh sách kho. Chọn “Tải lại danh mục” để thử lại.');
    setCatalogLoading(false);
  }, []);
  useEffect(() => {
    void refreshCatalog();
    const refresh = () => { void refreshCatalog(); };
    window.addEventListener('focus', refresh);
    return () => { catalogRequest.current++; window.removeEventListener('focus', refresh); };
  }, [refreshCatalog]);

  useEffect(() => {
    if (saved) return;
    try {
      if (hasIssueContent(form, user.name)) localStorage.setItem(draftKey, JSON.stringify({ form, requestId }));
      else localStorage.removeItem(draftKey);
      setStorageError('');
    }
    catch { setStorageError('Trình duyệt chưa giữ được bản nháp. Hãy lưu phiếu trước khi đóng trang.'); }
  }, [form, requestId, saved, draftKey, user.name]);

  useEffect(() => {
    if (!preview || pendingAction) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !savingRef.current) setPreview(null);
      if (event.key === 'Tab') {
        const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.issue-preview-root button:not(:disabled)'));
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview, pendingAction]);

  useEffect(() => {
    if (!pendingAction) return;
    const previous = document.activeElement as HTMLElement | null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setPendingAction(null); setError(''); }
      if (event.key === 'Tab') {
        const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.issue-confirm button'));
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); previous?.focus(); };
  }, [pendingAction]);

  const change = <K extends keyof StockIssueData>(key: K, value: StockIssueData[K]) => { setForm(prev => ({ ...prev, [key]: value })); setError(''); };
  const refreshCustomers = () => { void Promise.resolve().then(() => onCustomersChanged?.()).catch(() => {}); };
  const updateLine = (index: number, value: Partial<StockIssueLine>) => setForm(prev => ({ ...prev, items: prev.items.map((line, i) => i === index ? { ...line, ...value } : line) }));
  const chooseCustomer = (customer: Customer) => {
    setForm(prev => ({
      ...prev, customerId: customer._id, recipient: prev.isOrganization ? customer.contactName || '' : customer.name,
      organizationName: prev.isOrganization ? customer.name : '', phone: customer.phone || '',
      address: customer.address || '', deliveryAddress: customer.deliveryAddress || customer.address || '',
    }));
    setCustomerQuery(''); setError('');
  };
  const changeCustomerType = (isOrganization: boolean) => {
    const customer = customers.find(entry => entry._id === form.customerId);
    setForm(prev => {
      const useCatalogName = isOrganization && !!customer && prev.recipient === customer.name;
      return {
        ...prev, isOrganization,
        organizationName: useCatalogName ? customer.name : prev.organizationName,
        recipient: useCatalogName ? customer.contactName || '' : prev.recipient,
      };
    });
  };
  const addProduct = (product: Product) => {
    setForm(prev => {
      return { ...prev, items: [...prev.items, { productId: product._id, name: product.name, sku: product.sku || product.barcode || '', unit: product.unit || '', requested: 1, quantity: 1, unitPrice: product.price || 0, vatRate: -1, discount: 0, discountType: 'amount' }] };
    });
    setProductQuery(''); setError('');
  };

  const replaceCurrent = (action: { copy?: StockIssueData; draft?: IssueDraft }, notice = '') => {
    setForm(action.draft?.form || (action.copy ? upgradeStockIssue(action.copy) : { ...freshIssue(user.name), ...(documentOnly && { documentOnly: true }) }));
    setRequestId(action.draft?.requestId || crypto.randomUUID()); setSaved(null); setPreview(null); setPendingAction(null); setError(''); setProductQuery(''); setCustomerQuery(''); setView('form'); setDraftNotice(notice);
  };
  const beginNew = (copy?: StockIssueData, draft?: IssueDraft) => {
    if (!saved && (hasIssueContent(form, user.name) || (!copy && !draft))) { setPendingAction({ kind: 'new', copy, draft }); return; }
    replaceCurrent({ copy, draft }, draft ? 'Đã mở bản nháp đã lưu.' : 'Đã tạo phiếu mới.');
  };
  const completeAction = (keepDraft: boolean) => {
    if (!pendingAction || savingRef.current) return;
    try {
      let nextDrafts: IssueDraft[];
      if (keepDraft && !saved) nextDrafts = archiveIssueDraft(localStorage, archiveKey, { form, requestId }, user.name);
      else {
        nextDrafts = readIssueDrafts(localStorage, archiveKey, user.name).filter(draft => draft.requestId !== requestId);
        localStorage.setItem(archiveKey, JSON.stringify(nextDrafts));
      }
      localStorage.removeItem(draftKey);
      setDrafts(nextDrafts);
      if (pendingAction.kind === 'delete') {
        replaceCurrent({}, 'Đã xóa nội dung phiếu hiện tại.');
      } else replaceCurrent(pendingAction, keepDraft ? 'Đã lưu bản nháp trên máy này và mở phiếu mới.' : 'Đã mở phiếu mới.');
    } catch {
      setError('Chưa cập nhật được bản nháp trên máy này. Phiếu hiện tại vẫn được giữ; vui lòng thử lại.');
    }
  };
  const openPreview = () => {
    try {
      if (!saved && !documentOnly && !form.warehouseId) throw new Error('Chọn kho trong danh sách để ghi nhận số lượng.');
      if (!saved && form.items.some(item => !item.productId)) throw new Error('Có dòng hàng chưa liên kết sản phẩm. Bỏ dòng đó và chọn lại sản phẩm từ danh mục.');
      setPreview({ data: saved || normalizeStockIssue(form), record: saved }); setError('');
    }
    catch (err) { setError((err as Error).message); }
  };

  const saveAndPrint = async (print: boolean) => {
    if (!preview || savingRef.current) return;
    savingRef.current = true; setSaving(true); setError('');
    try {
      let record = preview.record;
      if (!record) {
        if (!canPost) throw new Error('Cần quyền thủ kho hoặc quản trị để ghi sổ chứng từ.');
        record = await api.post('/api/stock-issues', { ...preview.data, requestId });
        setSaved(record); setPreview({ data: record!, record });
        if (record?.documentType !== 'receipt') refreshCustomers();
        void refreshCatalog();
        void Promise.resolve().then(() => onInventoryChanged?.()).catch(() => {});
        try { localStorage.removeItem(draftKey); } catch { /* The saved server record remains available. */ }
        try {
          const nextDrafts = readIssueDrafts(localStorage, archiveKey, user.name).filter(draft => draft.requestId !== record!.requestId);
          localStorage.setItem(archiveKey, JSON.stringify(nextDrafts)); setDrafts(nextDrafts);
        } catch { setStorageError('Phiếu đã lưu vào hệ thống, nhưng chưa dọn được bản nháp trên máy này.'); }
      }
      if (print) { await nextFrame(); await document.fonts.ready; window.print(); }
    } catch (err) { setError(readableError(err)); }
    finally { savingRef.current = false; setSaving(false); }
  };

  const matches = <T,>(entries: T[], query: string, label: (entry: T) => string) => entries.filter(entry => findText(label(entry)).includes(findText(query.trim()))).slice(0, 8);

  function chooseDocumentType(type: DocumentType) {
    setEditingQuotation(type === 'quotation');
    if (type === 'quotation' || type === (form.documentType ?? 'stock-issue')) return;
    // A saved document is immutable. Switching its type starts a fresh form.
    if (saved) replaceCurrent({});
    setForm(previous => ({
      ...previous, documentType: type, sourceIssueId: undefined, sourceOrderId: undefined,
      reason: Object.values(reasons).includes(previous.reason) ? reasons[type] : previous.reason,
      ...(type === 'receipt' && { debitAccount: '', creditAccount: '', customerId: '' }),
    }));
    setError('');
  }

  if (editingQuotation) {
    return <QuotationManagement products={catalogProducts} customers={customers} user={user} onCustomersChanged={onCustomersChanged}
      onDocumentTypeChange={chooseDocumentType} />;
  }

  return <div className="issue-app">
    <header className="issue-heading"><div><div className="issue-eyebrow">XUẤT PHIẾU</div><h1>{documentName(form.documentType)}</h1><p>{documentOnly ? 'Phiếu không gắn kho: lưu và in, không thay đổi tồn kho.' : receipt ? 'Ghi sổ để cộng hàng vào kho nhận.' : form.sourceIssueId || form.sourceOrderId ? 'Chứng từ liên kết với lần xuất hàng đã ghi nhận.' : 'Ghi sổ để trừ hàng tại kho xuất.'}</p></div><button type="button" className="issue-button secondary" onClick={() => { setView(view === 'form' ? 'history' : 'form'); setError(''); }}><FileText size={20} />{view === 'form' ? 'Phiếu đã lưu' : 'Về phiếu đang lập'}</button></header>
    {syncStatus && <p role="status" className={syncStatus.state === 'error' ? 'issue-error' : 'issue-draft'}><strong>Kết nối AppSheet: </strong>{syncStatus.message}</p>}
    <div className="issue-current-actions">
      <button type="button" className="issue-button secondary" disabled={saving} onClick={() => beginNew(freshIssue(user.name))}><Plus size={18} />Tạo phiếu mới</button>
      <button type="button" className="issue-button secondary" disabled={saving} onClick={() => beginNew({ ...freshIssue(user.name), documentOnly: true })}><Plus size={18} />Tạo phiếu không gắn kho</button>
      <button type="button" className="issue-button danger" disabled={saving} onClick={() => setPendingAction({ kind: 'delete' })}><Trash2 size={18} />Xóa phiếu hiện tại</button>
      <button type="button" className="issue-button secondary" disabled={catalogLoading} onClick={() => { void refreshCatalog(); refreshCustomers(); }}>{catalogLoading ? 'Đang tải danh mục…' : 'Tải lại danh mục'}</button>
    </div>
    {drafts.length > 0 && <details className="issue-card issue-draft-list"><summary>Bản nháp đã lưu trên máy này ({drafts.length})</summary><div className="issue-history">{drafts.map(draft => <button type="button" key={draft.requestId} onClick={() => beginNew(undefined, draft)}><span><strong>{(draft.form.isOrganization && draft.form.organizationName) || draft.form.recipient || 'Chưa nhập người nhận'}</strong><small>{documentName(draft.form.documentType)} · {draft.form.date} · {draft.form.items.length} mặt hàng · {draft.form.warehouseName || 'Chưa chọn kho'}</small></span><span>Mở bản nháp</span></button>)}</div></details>}
    {view === 'history' ? <StockIssueHistory onOpen={record => { setPreview({ data: record, record }); setError(''); }} /> : <>
      <div className="issue-steps"><span><b>1</b> {receipt ? 'Người giao & kho' : 'Người nhận & kho'}</span><span><b>2</b> {receipt ? 'Hàng nhập' : 'Hàng xuất'}</span><span><b>3</b> Xem phiếu & in</span></div>
      {saved ? <div className="issue-success" role="status"><Check size={20} /><span>Đã lưu <strong>{saved.number}</strong>. Bạn có thể in lại hoặc lập phiếu tiếp theo.</span></div> : <p className="issue-draft" role="status">{storageError || `${draftNotice} Bản nháp được tự giữ trên máy này khi bạn nhập. ${documentOnly ? 'Chọn “Lưu phiếu”' : 'Chọn “Ghi sổ”'} sau khi kiểm tra phiếu.`}</p>}
      <section className="issue-card"><DocumentTypeSelect value={form.documentType ?? 'stock-issue'} onChange={chooseDocumentType} disabled={saving} /></section>
      <fieldset disabled={!!saved || saving} className="issue-form-fields">
        <section className="issue-card"><h2><span className="issue-step">1</span> {receipt ? 'Người giao & kho nhập' : 'Người nhận & kho xuất'}</h2>
          <div className="issue-grid">
            {!receipt && <><div className="issue-wide"><Field label="Tìm khách hàng có sẵn"><div className="issue-search"><Search size={19} /><input placeholder="Gõ tên hoặc số điện thoại…" value={customerQuery} onChange={event => setCustomerQuery(event.target.value)} /></div></Field>
              {customerQuery.trim() && <div className="issue-results">{matches(customers, customerQuery, c => `${c.name} ${c.phone || ''} ${c.deliveryAddress || c.address || ''}`).map(customer => <button type="button" key={customer._id} onClick={() => chooseCustomer(customer)}><strong>{customer.name}</strong><small>{customer.phoneRaw || customer.phone || 'Chưa có SĐT'} {(customer.deliveryAddress || customer.address) ? `· ${customer.deliveryAddress || customer.address}` : ''}</small></button>)}{!matches(customers, customerQuery, c => `${c.name} ${c.phone || ''} ${c.deliveryAddress || c.address || ''}`).length && <p>Chưa tìm thấy khách. Bạn có thể nhập thông tin bên dưới.</p>}</div>}
            </div>
            <p className="issue-hint issue-wide">Khách mới sẽ được tự động lưu vào danh mục khi lưu phiếu.</p></>}
            <label className="issue-customer-type issue-wide"><input type="checkbox" checked={!!form.isOrganization} onChange={event => changeCustomerType(event.target.checked)} />{receipt ? 'Bên giao là tổ chức' : 'Khách đơn vị'}</label>
            <Field label={receipt ? 'Họ và tên người giao hàng' : 'Họ và tên người nhận hàng'}><input value={form.recipient} onChange={event => { change('recipient', event.target.value); if (!form.isOrganization) change('customerId', ''); }} /></Field>
            <Field label={receipt ? 'SĐT người giao' : 'SĐT người nhận'}><input type="tel" maxLength={30} value={form.phone} onChange={event => change('phone', event.target.value)} /></Field>
            {form.isOrganization && <>
              <Field label="Tên đơn vị" wide><input value={form.organizationName ?? ''} onChange={event => { change('organizationName', event.target.value); change('customerId', ''); }} /></Field>
              <Field label={receipt ? 'Địa chỉ đơn vị giao hàng' : 'Địa chỉ đơn vị nhận hàng'} wide><input value={form.address} onChange={event => change('address', event.target.value)} /></Field>
            </>}
            <Field label={receipt ? 'Địa chỉ bên giao' : 'Địa chỉ nhận hàng'} wide><input value={form.deliveryAddress} onChange={event => change('deliveryAddress', event.target.value)} /></Field>
            <Field label="Người lập phiếu"><input value={form.creator} onChange={event => change('creator', event.target.value)} /></Field>
            <Field label="SĐT người lập phiếu"><input type="tel" maxLength={30} value={form.creatorPhone ?? ''} onChange={event => change('creatorPhone', event.target.value)} /></Field>
            {documentOnly ? <Field label="Tên kho / địa điểm (không bắt buộc)"><input value={form.warehouseName} onChange={event => change('warehouseName', event.target.value)} placeholder="Nhập nếu cần hiển thị trên phiếu" /></Field> : <Field label={receipt ? 'Kho nhập *' : 'Kho xuất *'}><select disabled={!!form.sourceIssueId} value={form.warehouseId} onChange={event => { const warehouse = warehouses.find(w => w._id === event.target.value); setForm(prev => ({ ...prev, warehouseId: warehouse?._id || '', warehouseName: warehouse?.name || '', warehouseLocation: warehouseAddress(warehouse) })); }}><option value="">Chọn kho</option>{warehouses.map(warehouse => <option value={warehouse._id} key={warehouse._id}>{warehouse.name}{warehouseAddress(warehouse) ? ` · ${warehouseAddress(warehouse)}` : ' · Chưa có địa chỉ'}</option>)}</select></Field>}
            {!documentOnly && !receipt && !form.sourceIssueId && <Field label="Đơn đã trừ kho (nếu có)">
              <select value={form.sourceOrderId || ''} onChange={event => change('sourceOrderId', event.target.value)}>
                <option value="">Không liên kết đơn — xuất kho mới</option>
                {form.sourceOrderId && !orders.some(order => order.stockDeducted && order._id === form.sourceOrderId) &&
                  <option value={form.sourceOrderId}>Mã đang lưu: {form.sourceOrderId} — chọn lại đơn nếu báo lỗi</option>}
                {orders.filter(order => order.stockDeducted).map(order =>
                  <option key={order._id} value={order._id}>{order.orderId || order._id} — {order.customerName}</option>)}
              </select>
              <small>Chỉ chọn khi đơn đã trừ tồn kho. Xuất hàng mới thì để “Không liên kết đơn”.</small>
            </Field>}
            {form.sourceIssueId && <p className="issue-hint">Bàn giao theo phiếu xuất đã ghi sổ. Số lượng và kho lấy từ phiếu gốc.</p>}
            <Field label="Địa chỉ kho" wide><input value={form.warehouseLocation} onChange={event => change('warehouseLocation', event.target.value)} placeholder="Địa chỉ này sẽ hiện trên phiếu in" /></Field>
            {form.warehouseId && !form.warehouseLocation && <p className="issue-hint issue-wide">Kho này chưa có địa chỉ. Nhập địa chỉ cho phiếu hoặc cập nhật trong Quản lý kho.</p>}
            {!documentOnly && warehouseError && <p className="issue-hint issue-wide">{warehouseError}</p>}
            <Field label={handover ? 'Ngày bàn giao *' : receipt ? 'Ngày nhập *' : 'Ngày xuất *'}><input type="date" value={form.date} onChange={event => change('date', event.target.value)} /></Field>
            <Field label={handover ? 'Lý do bàn giao *' : receipt ? 'Lý do nhập *' : 'Lý do xuất *'}><input value={form.reason} onChange={event => change('reason', event.target.value)} /></Field>
          </div>
        </section>
        <section className="issue-card"><h2><span className="issue-step">2</span> {receipt ? 'Hàng nhập' : 'Hàng xuất'}</h2>
          <fieldset className="issue-form-fields" disabled={!!form.sourceIssueId}>
          <Field label="Tìm sản phẩm"><div className="issue-search"><Search size={19} /><input value={productQuery} onChange={event => setProductQuery(event.target.value)} placeholder="Gõ tên hàng, mã hàng hoặc mã vạch…" /></div></Field>
          {catalogError && <p role="alert" className="issue-error">{catalogError}</p>}
          {productQuery.trim() && <div className="issue-results">{matches(catalogProducts, productQuery, p => `${p.name} ${p.sku || ''} ${p.barcode || ''}`).map(product => <button type="button" key={product._id} disabled={form.items.length >= 100} onClick={() => addProduct(product)}><strong>{product.name}</strong><small>{product.sku || product.barcode || 'Chưa có mã'}{form.warehouseId && <> · Tồn tại kho: {product.warehouseStock?.[form.warehouseId] || 0} {product.unit}</>}{!handover && <> · Giá danh mục: {money(product.price || 0)} đ</>}{product.active === false ? ' · Đang ẩn trên cửa hàng' : ''}</small></button>)}{!matches(catalogProducts, productQuery, p => `${p.name} ${p.sku || ''} ${p.barcode || ''}`).length && <p>{catalogLoading ? 'Đang tải sản phẩm…' : 'Chưa có trong danh mục. Thử tải lại danh mục hoặc tạo sản phẩm trước khi lập phiếu.'}</p>}</div>}
          {handover ? <p className="issue-hint">Kiểm tra tên hàng, đơn vị tính và số lượng bàn giao trước khi in.</p> : <p className="issue-hint">Kiểm tra đơn vị tính, giá bán chưa VAT và thuế suất từng sản phẩm trước khi in. Mỗi lần chọn sản phẩm sẽ thêm một dòng riêng. Với hàng tặng, đặt đơn giá của dòng đó là 0 đồng; bạn có thể chỉnh số lượng trên từng dòng.</p>}
          {!form.items.length && <div className="issue-empty"><FileText size={30} /><p>Chưa có hàng trên phiếu</p><small>Tìm và chọn sản phẩm từ danh mục ở trên.</small></div>}
          <div className="issue-lines">{form.items.map((item, index) => <section className="issue-line" key={index} aria-label={`Mặt hàng ${index + 1}`}>
            <div className="issue-section-title"><h3>Mặt hàng {index + 1}</h3><button type="button" className="issue-remove" aria-label={`Xóa mặt hàng ${index + 1}`} onClick={() => setForm(prev => ({ ...prev, items: prev.items.filter((_, i) => i !== index) }))}><Trash2 size={16} />Bỏ dòng</button></div>
            <div className="issue-line-grid">
              <Field label="Tên hàng *" wide><input value={item.name} onChange={event => updateLine(index, { name: event.target.value })} placeholder="Tên sản phẩm trên phiếu" /></Field>
              <Field label="Mã hàng"><input value={item.sku} onChange={event => updateLine(index, { sku: event.target.value })} /></Field>
              <Field label="Đơn vị tính *"><input list="issue-units" placeholder="Chai, hộp, thùng…" value={item.unit} onChange={event => updateLine(index, { unit: event.target.value })} /></Field>
              <Field label="Số lượng yêu cầu *"><input type="number" min="0.001" max="1000000" step="any" value={item.requested || ''} onChange={event => { const requested = Number(event.target.value); updateLine(index, { requested, quantity: item.quantity === item.requested ? requested : item.quantity }); }} /></Field>
              <Field label={handover ? 'Số lượng bàn giao *' : receipt ? 'Số lượng thực nhập *' : 'Số lượng thực xuất *'}><input type="number" min="0" max={item.requested} step="any" value={item.quantity} onChange={event => updateLine(index, { quantity: Number(event.target.value) })} /></Field>
              {!handover && <Field label="Đơn giá (đ) *"><input type="number" min="0" max="1000000000" step="1" value={item.unitPrice} onChange={event => updateLine(index, { unitPrice: Number(event.target.value) })} /></Field>}
              {!handover && <Field label="VAT *"><select value={item.vatRate} onChange={event => updateLine(index, { vatRate: Number(event.target.value) })}><option value={-1}>Chọn thuế suất</option>{[0, 5, 8, 10].map(rate => <option key={rate} value={rate}>{rate}%</option>)}</select></Field>}
              {!handover && <Field label="Chiết khấu"><div className="issue-discount-input"><input aria-label={`Chiết khấu ${index + 1}`} type="number" min="0" step={item.discountType === 'percent' ? '0.01' : '1'} max={item.discountType === 'percent' ? 100 : totals.lines[index]} value={item.discount ?? 0} onChange={event => updateLine(index, { discount: Number(event.target.value) })} /><select aria-label={`Đơn vị chiết khấu từng dòng ${index + 1}`} value={item.discountType ?? 'amount'} onChange={event => updateLine(index, { discountType: event.target.value as 'amount' | 'percent', discount: 0 })}><option value="amount">đ</option><option value="percent">%</option></select></div></Field>}
              <Field label="Ghi chú" wide><input maxLength={300} value={item.note ?? ''} onChange={event => updateLine(index, { note: event.target.value })} /></Field>
              {!handover && <div className="issue-line-total"><span>Thành tiền chưa VAT</span><strong>{money(totals.taxable[index])} đ</strong></div>}
              {!handover && <div className="issue-line-total"><span>VAT sau các chiết khấu</span><strong>{item.vatRate! >= 0 ? `${money(totals.lineVat[index])} đ` : 'Chọn VAT'}</strong></div>}
              {!handover && <div className="issue-line-total"><span>Thành tiền đã VAT</span><strong>{item.vatRate! >= 0 ? `${money(totals.taxable[index] + totals.lineVat[index])} đ` : 'Chọn VAT'}</strong></div>}
            </div>
          </section>)}</div>
          <datalist id="issue-units">{['Chai', 'Hộp', 'Thùng', 'Gói', 'Cái', 'Bộ', 'Kg', 'Lít'].map(unit => <option value={unit} key={unit} />)}</datalist>
          </fieldset>
          {!handover && <><div className="issue-totals">
            <Field label="Chiết khấu tổng bill"><div className="issue-discount-input"><input aria-label="Chiết khấu tổng bill" type="number" min="0" max={form.billDiscountType === 'percent' ? 100 : totals.subtotal - totals.productDiscount} step={form.billDiscountType === 'percent' ? '0.01' : '1'} value={form.billDiscount ?? 0} onChange={event => change('billDiscount', Number(event.target.value))} /><select aria-label="Đơn vị chiết khấu tổng bill" value={form.billDiscountType ?? 'amount'} onChange={event => { change('billDiscountType', event.target.value as 'amount' | 'percent'); change('billDiscount', 0); }}><option value="amount">đ</option><option value="percent">%</option></select></div></Field>
            <div><span>Tiền hàng</span><strong>{money(totals.subtotal)} đ</strong></div>
            <div><span>Chiết khấu</span><strong>{money(totals.productDiscount)} đ</strong></div>
            <div><span>Chiết khấu tổng bill</span><strong>{money(totals.billDiscount)} đ</strong></div>
            <div className="issue-grand-total"><span>Tổng tiền thanh toán</span><strong>{form.items.some(item => item.vatRate! < 0) ? 'Chọn đủ VAT' : `${money(totals.total)} đ`}</strong></div>
          </div>
          <p className="issue-hint">Chiết khấu áp dụng trước VAT; chiết khấu tổng bill phân bổ theo tiền hàng sau chiết khấu từng dòng. Chọn thuế suất theo từng mặt hàng.</p></>}
        </section>
        {!handover && <section className="issue-card issue-display-options"><h2><span className="issue-step">3</span> Hiển thị trên phiếu</h2>
          <DisplayOptions data={form} onChange={settings => setForm(prev => ({ ...prev, ...settings }))} />
          <p className="issue-hint">Tùy chọn áp dụng cho bản xem trước và bản in. Tổng tiền thanh toán vẫn tính đầy đủ VAT và chiết khấu đã nhập.</p>
        </section>}
        <details className="issue-card issue-options"><summary>Thông tin công ty, giao hàng & người ký <span>Chỉ mở khi cần thay đổi</span></summary><div className="issue-grid">
          <Field label="Chọn công ty lập phiếu" wide><select value={selectedCompany?.name ?? 'custom'} onChange={event => {
            const company = STOCK_ISSUE_COMPANIES.find(option => option.name === event.target.value);
            if (company) {
              setForm(prev => ({ ...prev, noCompany: company.name === '', companyName: company.name, companyAddress: company.address, paymentInfo: company.paymentInfo }));
              setError('');
            }
          }}>
            {!selectedCompany && <option value="custom">Thông tin công ty đang nhập</option>}
            {STOCK_ISSUE_COMPANIES.map(company => <option key={company.name} value={company.name}>{company.name || 'Không chọn công ty'}</option>)}
          </select></Field>
          {!form.noCompany && <>
            <Field label="Tên công ty *" wide><input value={form.companyName} onChange={event => {
              const companyName = event.target.value;
              setForm(prev => {
                const paymentInfo = companyPaymentInfo(companyName) || (prev.paymentInfo === companyPaymentInfo(prev.companyName) ? '' : prev.paymentInfo);
                return { ...prev, companyName, paymentInfo };
              });
            }} /></Field>
            <Field label="Địa chỉ công ty *" wide><input value={form.companyAddress} onChange={event => change('companyAddress', event.target.value)} /></Field>
          </>}
          {!handover && <Field label="Thông tin thanh toán" wide><input maxLength={500} value={form.paymentInfo ?? ''} onChange={event => change('paymentInfo', event.target.value)} /></Field>}
          <Field label="Chứng từ gốc kèm theo"><input value={form.attachments} onChange={event => change('attachments', event.target.value)} /></Field>
          {!handover && <Field label="Tài khoản Nợ"><input value={form.debitAccount} onChange={event => change('debitAccount', event.target.value)} /></Field>}
          {!handover && <Field label="Tài khoản Có"><input value={form.creditAccount} onChange={event => change('creditAccount', event.target.value)} /></Field>}
          {(handover ? ([['keeper', 'Bên giao'], ['receiver', 'Bên nhận']] as const) : ([['receiver', 'Người nhận hàng ký'], ['keeper', 'Thủ kho'], ['accountant', 'Kế toán trưởng'], ['director', 'Giám đốc']] as const)).map(([key, label]) => <Field label={label} key={key}><input value={form[key]} onChange={event => change(key, event.target.value)} placeholder="Có thể để trống để ký tay" /></Field>)}
        </div></details>
      </fieldset>
      <p className="issue-hint">{documentOnly ? 'Phiếu này chỉ lưu chứng từ, không cộng/trừ tồn kho và không cần dữ liệu nhập xuất của kho.' : !canPost ? 'Chỉ thủ kho và quản trị viên được ghi sổ. Bạn có thể soạn nháp và xem lại chứng từ đã lưu.' : form.sourceIssueId || form.sourceOrderId ? 'Ghi sổ chứng từ liên kết giữ nguyên số tồn của lần xuất gốc.' : receipt ? 'Khi ghi sổ, số lượng thực nhập được cộng vào kho đã chọn.' : 'Khi ghi sổ, số lượng thực xuất được trừ khỏi kho đã chọn.'}</p>
      <footer className="issue-action-bar">{handover ? <div><small>Biên bản bàn giao</small><strong>{form.items.length} mặt hàng</strong></div> : <div><small>Tổng tiền thanh toán</small><strong>{form.items.some(item => item.vatRate! < 0) ? 'Chọn đủ VAT' : `${money(totals.total)} đ`}</strong></div>}<button type="button" className="issue-button primary" onClick={openPreview}><Printer size={22} />Xem phiếu & in</button></footer>
    </>}
    {pendingAction && createPortal(<div className="issue-confirm-overlay"><section className="issue-confirm" role="dialog" aria-modal="true" aria-labelledby="issue-confirm-title">
      <h2 id="issue-confirm-title">{pendingAction.kind === 'delete' ? 'Bạn có chắc muốn xóa phiếu hiện tại?' : 'Lưu nháp hay bỏ phiếu đang soạn?'}</h2>
      <p>{pendingAction.kind === 'delete' ? 'Nội dung đang mở và bản nháp tương ứng trên máy này sẽ được xóa. Phiếu đã lưu trong hệ thống vẫn nằm trong lịch sử.' : 'Chọn lưu nháp để mở lại sau, hoặc bỏ nội dung đang soạn trước khi mở phiếu khác.'}</p>
      {error && <p role="alert" className="issue-error">{error}</p>}
      <div className="issue-confirm-actions"><button autoFocus type="button" className="issue-button secondary" onClick={() => { setPendingAction(null); setError(''); }}>Hủy</button>{pendingAction.kind === 'new' && <button type="button" className="issue-button primary" onClick={() => completeAction(true)}>Lưu nháp</button>}<button type="button" className="issue-button danger" onClick={() => completeAction(false)}>{pendingAction.kind === 'delete' ? 'Chắc chắn xóa' : 'Bỏ phiếu đang soạn'}</button></div>
    </section></div>, document.body)}
    {error && !preview && !pendingAction && <div className="issue-error issue-error-fixed" role="alert">{error}<button aria-label="Đóng thông báo" onClick={() => setError('')}><X size={18} /></button></div>}
    {preview && createPortal(<div className="issue-preview-root" role="dialog" aria-modal="true" aria-label={documentName(preview.data.documentType)}>
      <div className="issue-preview-toolbar"><button autoFocus type="button" className="issue-button secondary" disabled={saving} onClick={() => { setPreview(null); setError(''); }}><ChevronLeft size={20} />Quay lại</button><div><strong>{preview.record ? preview.record.number : 'Kiểm tra phiếu trước khi in'}</strong><small>Khổ A4 · Chọn “Lưu dưới dạng PDF” trong cửa sổ in để tải PDF.</small></div><div className="issue-preview-actions">{canPost && preview.record && !['receipt', 'handover'].includes(preview.record.documentType || '') && ['posted', 'linked'].includes(preview.record.inventoryStatus || '') && <button type="button" className="issue-button secondary" disabled={saving} onClick={() => beginNew({ ...preview.data, documentType: 'handover', reason: reasons.handover, sourceOrderId: undefined, sourceIssueId: preview.record!._id })}>Lập bàn giao theo phiếu này</button>}
          {preview.record ? <button type="button" className="issue-button secondary" disabled={saving} onClick={() => beginNew({ ...preview.data, sourceIssueId: undefined, sourceOrderId: undefined })}><Copy size={18} />Sao chép thành phiếu mới</button> : <button type="button" className="issue-button secondary" disabled={saving || !canPost} onClick={() => saveAndPrint(false)}>{preview.data.documentOnly ? 'Lưu phiếu' : 'Ghi sổ'}</button>}<button type="button" className="issue-button primary" disabled={saving || (!preview.record && !canPost)} onClick={() => saveAndPrint(true)}><Printer size={20} />{saving ? 'Đang chuẩn bị…' : preview.record ? 'In phiếu / Lưu PDF' : preview.data.documentOnly ? 'Lưu phiếu & in' : 'Ghi sổ & in'}</button></div></div>
      {error && <div className="issue-error" role="alert">{error}</div>}
      {preview.data.documentType !== 'handover' && preview.data.pricingVersion === 2 && <div className="issue-print-options">
        <strong>Hiển thị trên phiếu</strong>
        <DisplayOptions data={preview.data} onChange={settings => {
          setPreview(prev => prev ? { ...prev, data: { ...prev.data, ...settings } } : prev);
          if (!preview.record) setForm(prev => ({ ...prev, ...settings }));
        }} />
        {preview.record && <small>Lựa chọn cho lần in này; nội dung phiếu đã lưu giữ nguyên.</small>}
      </div>}
      {preview.record && <p className="issue-preview-notice" role="status"><Check size={16} />{preview.record.inventoryStatus === 'document-only' ? 'Đã lưu phiếu không gắn kho, không thay đổi tồn kho.' : preview.record.inventoryStatus === 'legacy' ? 'Chứng từ cũ, chưa ghi biến động kho.' : preview.record.inventoryStatus === 'linked' ? 'Chứng từ liên kết với lần xuất hàng trước.' : 'Đã ghi sổ kho.'} In lại giữ nguyên tồn kho.</p>}
      <div className="issue-paper-scroll"><div className="issue-paper-fit" style={{ zoom: paperScale }}><StockIssuePaper data={preview.data} number={preview.record?.number} /></div></div>
    </div>, document.body)}
  </div>;
}

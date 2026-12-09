import React, { useState, useEffect, useCallback } from 'react';
import { Quotation, StudioProfile, BookingStatus, PaymentStatus } from './types';
import { EMPTY_STUDIO_PROFILE } from './constants';
import { api, getStoredSession, setOnUnauthorized } from './services/api';
import { Navbar, NavTab } from './components/Navbar';
import { AdminLogin } from './components/AdminLogin';
import { DashboardView } from './components/DashboardView';
import { QuotationForm } from './components/QuotationForm';
import { QuotationHistoryView } from './components/QuotationHistoryView';
import { StudioSettingsView } from './components/StudioSettingsView';
import { QuotationPreviewModal } from './components/QuotationPreviewModal';
import { generateWhatsAppMessage, getWhatsAppUrl } from './utils/formatters';

export default function App() {
  // Authentication State (backed by Supabase session token)
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => {
    return Boolean(getStoredSession());
  });

  const [currentTab, setCurrentTab] = useState<NavTab>('dashboard');
  const [quotations, setQuotations] = useState<Quotation[]>([]);
  const [studioProfile, setStudioProfile] = useState<StudioProfile>(EMPTY_STUDIO_PROFILE);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Active Edit Quotation (if editing an existing one)
  const [editingQuotation, setEditingQuotation] = useState<Quotation | null>(null);

  // A4 Preview Modal State
  const [previewQuotation, setPreviewQuotation] = useState<Quotation | null>(null);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [previewInitialAction, setPreviewInitialAction] = useState<'jpg' | 'pdf' | null>(null);

  // Toast feedback
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage(null);
    }, 4000);
  }, []);

  const handleLogout = useCallback(() => {
    api.logout();
    setIsAuthenticated(false);
    setQuotations([]);
    setStudioProfile(EMPTY_STUDIO_PROFILE);
    setEditingQuotation(null);
    setIsPreviewOpen(false);
    setLoadError(null);
  }, []);

  useEffect(() => {
    setOnUnauthorized(() => {
      handleLogout();
      showToast('Session expired. Please sign in again.');
    });
    return () => setOnUnauthorized(null);
  }, [handleLogout, showToast]);

  // Fetch quotations and studio settings from Supabase
  const loadData = useCallback(async () => {
    try {
      setIsLoadingData(true);
      setLoadError(null);
      const [quotesData, settingsData] = await Promise.all([
        api.getQuotations(),
        api.getSettings()
      ]);
      setQuotations(quotesData);
      setStudioProfile(settingsData);
    } catch (err: any) {
      console.error('Failed to load data from Supabase:', err);
      setLoadError(err?.message || 'Failed to load data from Supabase database.');
    } finally {
      setIsLoadingData(false);
    }
  }, []);

  useEffect(() => {
    if (isAuthenticated) {
      loadData();
    } else {
      api
        .getBranding()
        .then((branding) => {
          setStudioProfile((prev) => ({
            ...prev,
            businessName: branding.businessName,
            tagline: branding.tagline,
            logoDataUrl: branding.logoDataUrl
          }));
        })
        .catch(() => {});
    }
  }, [isAuthenticated, loadData]);

  // Auth Handlers
  const handleLoginSuccess = () => {
    setIsAuthenticated(true);
    setCurrentTab('dashboard');
    showToast('Signed in to Studio Admin Portal');
  };

  // Navigation Handlers
  const handleCreateNew = () => {
    setEditingQuotation(null);
    setCurrentTab('create');
  };

  const handleEditQuotation = (q: Quotation) => {
    setEditingQuotation(q);
    setCurrentTab('create');
  };

  // Preview Handlers
  const handlePreviewQuotation = (q: Quotation, action: 'jpg' | 'pdf' | null = null) => {
    setPreviewQuotation(q);
    setPreviewInitialAction(action);
    setIsPreviewOpen(true);
  };

  const handleDownloadPdf = (q: Quotation) => {
    handlePreviewQuotation(q, 'pdf');
  };

  const handleDownloadJpg = (q: Quotation) => {
    handlePreviewQuotation(q, 'jpg');
    showToast(`Generating high-resolution JPG for ${q.id}...`);
  };

  const handleShareWhatsApp = (q: Quotation) => {
    const msg = generateWhatsAppMessage(q, studioProfile);
    const targetPhone = q.customer.whatsapp || q.customer.mobile;
    if (!targetPhone) {
      showToast('No phone number saved for this quotation.');
      return;
    }
    const url = getWhatsAppUrl(targetPhone, msg);
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleSaveSuccess = (saved: Quotation) => {
    setQuotations((prev) => {
      const index = prev.findIndex((item) => item.id === saved.id);
      if (index !== -1) {
        const next = [...prev];
        next[index] = saved;
        return next;
      }
      return [saved, ...prev];
    });

    showToast(`Quotation ${saved.id} successfully saved to Supabase!`);
  };

  const handleSaveQuotationDirect = async (q: Quotation): Promise<Quotation> => {
    let saved: Quotation;
    const isRealId =
      q.id && !q.id.includes('PREVIEW') && !q.id.includes('DRAFT') && !q.id.includes('PENDING');
    const exists = isRealId && quotations.some((item) => item.id === q.id);

    if (exists) {
      saved = await api.updateQuotation(q.id, q);
    } else {
      saved = await api.createQuotation(q);
    }
    handleSaveSuccess(saved);
    setPreviewQuotation(saved);
    return saved;
  };

  const handleDuplicateQuotation = async (id: string) => {
    const duplicated = await api.duplicateQuotation(id);
    setQuotations((prev) => [duplicated, ...prev]);
    showToast(`Created duplicate quotation ${duplicated.id}`);
  };

  const handleDeleteQuotation = async (id: string) => {
    await api.deleteQuotation(id);
    setQuotations((prev) => prev.filter((q) => q.id !== id));
    showToast(`Quotation ${id} deleted`);
  };

  const handleUpdateStatus = async (
    id: string,
    status: BookingStatus,
    paymentStatus: PaymentStatus
  ) => {
    const updated = await api.updateQuotation(id, { status, paymentStatus });
    setQuotations((prev) =>
      prev.map((q) =>
        q.id === id ? { ...q, status: updated.status, paymentStatus: updated.paymentStatus } : q
      )
    );
    showToast(`Updated status for ${id}`);
  };

  const handleUpdateSettings = async (settings: Partial<StudioProfile>) => {
    const updated = await api.updateSettings(settings);
    setStudioProfile(updated);
    showToast('Studio settings saved to Supabase');
  };

  const handleChangePassword = async (curr: string, next: string) => {
    return await api.changePassword(curr, next);
  };

  if (!isAuthenticated) {
    return (
      <AdminLogin
        onLoginSuccess={handleLoginSuccess}
        logoUrl={studioProfile.logoDataUrl}
        businessName={studioProfile.businessName}
        tagline={studioProfile.tagline}
      />
    );
  }

  return (
    <div className="min-h-screen bg-stone-100 flex flex-col font-sans">
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 bg-stone-900 text-white px-4 py-2.5 rounded-xl shadow-xl border border-amber-500/40 text-xs font-semibold flex items-center gap-2 animate-bounce">
          <span className="w-2 h-2 rounded-full bg-amber-400" />
          <span>{toastMessage}</span>
        </div>
      )}

      <Navbar
        currentTab={currentTab}
        onTabChange={(tab) => {
          if (tab === 'create') setEditingQuotation(null);
          setCurrentTab(tab);
        }}
        onLogout={handleLogout}
        logoUrl={studioProfile.logoDataUrl}
        businessName={studioProfile.businessName}
        tagline={studioProfile.tagline}
        quotationCount={quotations.length}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 pt-6">
        {isLoadingData ? (
          <div className="py-24 flex flex-col items-center justify-center gap-3">
            <div className="w-8 h-8 border-3 border-amber-500 border-t-transparent rounded-full animate-spin" />
            <span className="text-xs text-stone-500 font-medium">
              Loading data from Supabase database...
            </span>
          </div>
        ) : loadError ? (
          <div className="my-12 max-w-lg mx-auto bg-white border border-red-200 rounded-2xl p-6 text-center space-y-3 shadow-xs">
            <h2 className="text-sm font-bold text-red-800">Database Connection Error</h2>
            <p className="text-xs text-red-700">{loadError}</p>
            <button
              onClick={loadData}
              className="px-4 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg cursor-pointer"
            >
              Retry Connection
            </button>
          </div>
        ) : (
          <>
            {currentTab === 'dashboard' && (
              <DashboardView
                quotations={quotations}
                studioProfile={studioProfile}
                onCreateNew={handleCreateNew}
                onViewHistory={() => setCurrentTab('history')}
                onPreviewQuotation={handlePreviewQuotation}
                onDownloadPdf={handleDownloadPdf}
                onDownloadJpg={handleDownloadJpg}
                onShareWhatsApp={handleShareWhatsApp}
                onEditQuotation={handleEditQuotation}
              />
            )}

            {currentTab === 'create' && (
              <QuotationForm
                key={editingQuotation ? editingQuotation.id : 'new-quotation'}
                initialQuotation={editingQuotation}
                studioProfile={studioProfile}
                onSaveSuccess={handleSaveSuccess}
                onOpenPreview={handlePreviewQuotation}
                onCancelEdit={() => {
                  setEditingQuotation(null);
                  setCurrentTab('history');
                }}
                onSaveDefaultServices={async (newServices) => {
                  await handleUpdateSettings({ defaultServices: newServices });
                }}
                onOpenSettings={() => setCurrentTab('settings')}
              />
            )}

            {currentTab === 'history' && (
              <QuotationHistoryView
                quotations={quotations}
                studioProfile={studioProfile}
                onPreviewQuotation={handlePreviewQuotation}
                onDownloadPdf={handleDownloadPdf}
                onDownloadJpg={handleDownloadJpg}
                onEditQuotation={handleEditQuotation}
                onDuplicateQuotation={handleDuplicateQuotation}
                onDeleteQuotation={handleDeleteQuotation}
                onUpdateStatus={handleUpdateStatus}
                onCreateNew={handleCreateNew}
              />
            )}

            {currentTab === 'settings' && (
              <StudioSettingsView
                studioProfile={studioProfile}
                onUpdateSettings={handleUpdateSettings}
                onChangePassword={handleChangePassword}
              />
            )}
          </>
        )}
      </main>

      <QuotationPreviewModal
        quotation={previewQuotation}
        studioProfile={studioProfile}
        isOpen={isPreviewOpen}
        onClose={() => {
          setIsPreviewOpen(false);
          setPreviewInitialAction(null);
        }}
        initialExportAction={previewInitialAction}
        onSaveQuotation={handleSaveQuotationDirect}
      />
    </div>
  );
}

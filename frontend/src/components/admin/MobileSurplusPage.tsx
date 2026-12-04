import { useCallback, useEffect, useRef, useState } from "react";
import { formatTry, type MobileSurplusReportResponse, type SurplusReason } from "../../app/shared";

type MobileSurplusPageProps = {
  request: <T>(endpoint: string, options?: { method?: "GET" | "POST"; payload?: unknown }) => Promise<T>;
};

// Sayfa acik oldukca veriyi bu aralikla kendiliginden yeniler.
const AUTO_REFRESH_MS = 60_000;

const REASON_LABEL: Record<SurplusReason, string> = {
  NO_OPEN_DEBT: "Açık borç yoktu",
  OVERPAYMENT: "Borçtan fazla yattı",
  NO_DOOR: "Daire belirlenemedi",
  UNAPPLIED: "Borca yazılmadı",
};

function formatDay(iso: string | null): string {
  if (!iso) {
    return "-";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  return new Intl.DateTimeFormat("tr-TR", {
    timeZone: "Europe/Istanbul",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

export function MobileSurplusPage({ request }: MobileSurplusPageProps) {
  const [data, setData] = useState<MobileSurplusReportResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(request);
  requestRef.current = request;
  const loadingRef = useRef(false);

  // silent=true: otomatik yenilemede ekran titremez, eski veri yerinde kalir.
  const load = useCallback(async (silent: boolean) => {
    if (loadingRef.current) {
      return;
    }
    loadingRef.current = true;
    if (!silent) {
      setBusy(true);
    }
    try {
      setData(await requestRef.current<MobileSurplusReportResponse>("/api/admin/reports/surplus-payments-mobile"));
      setError(null);
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : "Fazla ödemeler alınamadı");
      }
    } finally {
      loadingRef.current = false;
      if (!silent) {
        setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void load(true);
      }
    }, AUTO_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void load(true);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  return (
    <section className="mm-page">
      <div className="mm-head">
        <div style={{ minWidth: 0 }}>
          <h3>Fazla Ödemeler</h3>
          <div className="mm-sub">
            {busy && !data ? "Yükleniyor..." : `Tahakkukla kapanmamış tahsilatlar · Son veri: ${formatDay(data?.lastDataAt ?? null)}`}
          </div>
        </div>
        <div className="mm-actions">
          <button className="btn" type="button" onClick={() => void load(false)} disabled={busy}>
            {busy ? "..." : "Yenile"}
          </button>
        </div>
      </div>

      {error ? <div className="mm-error">{error}</div> : null}

      {data ? (
        <>
          <div className="mm-total">
            <span>
              Toplam boşta kalan ({data.totals.paymentCount} ödeme, {data.totals.apartmentCount} daire)
            </span>
            <b>{formatTry(data.totals.surplus)}</b>
          </div>

          {data.apartments.length === 0 ? <div className="mm-sub">Boşta kalan ödeme yok.</div> : null}

          {data.apartments.map((apartment) => (
            <div className="mm-apt mm-apt-bad" key={apartment.doorNo ?? "belirsiz"}>
              <div className="mm-apt-head">
                <div className="mm-no">{apartment.doorNo ?? "?"}</div>
                <div className="mm-name">
                  <div className="mm-name-main">{apartment.doorNo ? apartment.name || `Daire ${apartment.doorNo}` : "Daire belirsiz"}</div>
                  <div className="mm-name-sub">{apartment.payments.length} ödeme</div>
                </div>
                <div className="mm-amount">{formatTry(apartment.surplus)}</div>
              </div>
              <div className="mm-items">
                {apartment.payments.map((payment) => (
                  <div className="mm-item" key={payment.paymentId} style={{ flexWrap: "wrap" }}>
                    <span className="mm-month">{formatDay(payment.paidAt)}</span>
                    <span className="mm-tag mm-tag-diger">{REASON_LABEL[payment.reason]}</span>
                    <span className="mm-item-amount">{formatTry(payment.surplus)}</span>
                    <div className="mm-name-sub" style={{ flexBasis: "100%" }}>
                      {payment.description}
                      {payment.total !== payment.surplus ? ` · ödeme ${formatTry(payment.total)}` : ""}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </>
      ) : null}
    </section>
  );
}

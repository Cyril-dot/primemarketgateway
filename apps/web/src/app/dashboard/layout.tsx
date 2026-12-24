import { Shell } from "@/components/dashboard/Shell";
import { ToastProvider } from "@/components/dashboard/Toasts";

export const metadata = { title: "Dashboard - PrimeMarket Pay" };

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <ToastProvider>
      <Shell>{children}</Shell>
    </ToastProvider>
  );
}

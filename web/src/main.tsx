import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import "@fontsource/heebo/400.css";
import "@fontsource/heebo/500.css";
import "@fontsource/heebo/700.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import { SettingsProvider } from "./settings-context";
import { IntegrityProvider } from "./integrity-context";
import { Layout } from "./components/Layout";
import { IntegrityPage } from "./pages/IntegrityPage";
import { SettingsPage } from "./pages/SettingsPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { BackupPage } from "./pages/BackupPage";
import { CustomersPage } from "./pages/CustomersPage";
import { CustomerPage } from "./pages/CustomerPage";
import { HoursPage } from "./pages/HoursPage";
import { NewReceiptPage } from "./pages/NewReceiptPage";
import { ImportReceiptPage } from "./pages/ImportReceiptPage";
import { ReceiptPage } from "./pages/ReceiptPage";
import { ReceiptsPage } from "./pages/ReceiptsPage";
import { DashboardPage } from "./pages/DashboardPage";

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: "/", element: <DashboardPage /> },
      { path: "/receipts", element: <ReceiptsPage /> },
      { path: "/receipts/new", element: <NewReceiptPage /> },
      { path: "/receipts/import", element: <ImportReceiptPage /> },
      { path: "/receipts/:id", element: <ReceiptPage /> },
      { path: "/customers", element: <CustomersPage /> },
      { path: "/customers/:id", element: <CustomerPage /> },
      { path: "/hours", element: <HoursPage /> },
      { path: "/settings", element: <SettingsPage /> },
      { path: "/integrity", element: <IntegrityPage /> },
      { path: "/backup", element: <BackupPage /> },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SettingsProvider>
      <IntegrityProvider>
        <RouterProvider router={router} />
      </IntegrityProvider>
    </SettingsProvider>
  </StrictMode>,
);

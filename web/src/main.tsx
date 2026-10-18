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
import { Layout } from "./components/Layout";
import { SettingsPage } from "./pages/SettingsPage";
import { Placeholder } from "./pages/Placeholder";
import { CustomersPage } from "./pages/CustomersPage";
import { CustomerPage } from "./pages/CustomerPage";
import { HoursPage } from "./pages/HoursPage";
import { NewReceiptPage } from "./pages/NewReceiptPage";
import { ReceiptPage } from "./pages/ReceiptPage";
import { ReceiptsPage } from "./pages/ReceiptsPage";

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      { path: "/", element: <Placeholder title="לוח בקרה" step={9} /> },
      { path: "/receipts", element: <ReceiptsPage /> },
      { path: "/receipts/new", element: <NewReceiptPage /> },
      { path: "/receipts/:id", element: <ReceiptPage /> },
      { path: "/customers", element: <CustomersPage /> },
      { path: "/customers/:id", element: <CustomerPage /> },
      { path: "/hours", element: <HoursPage /> },
      { path: "/settings", element: <SettingsPage /> },
      { path: "*", element: <Placeholder title="העמוד לא נמצא" step={0} /> },
    ],
  },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SettingsProvider>
      <RouterProvider router={router} />
    </SettingsProvider>
  </StrictMode>,
);

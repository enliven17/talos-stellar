import { Suspense } from "react";
import { MarketplaceClient } from "./marketplace-client";
import { getServerTranslations } from "@/lib/i18n/server";

export async function generateMetadata() {
  const { t } = await getServerTranslations();
  return {
    title: t("marketplace.metadata.title"),
    description: t("marketplace.metadata.description"),
  };
}

export default async function MarketplacePage() {
  const { t } = await getServerTranslations();
  return (
    <Suspense
      fallback={
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-12 text-center text-muted text-sm">
          {t("marketplace.loading")}
        </div>
      }
    >
      <MarketplaceClient />
    </Suspense>
  );
}

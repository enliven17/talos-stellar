import { WebhooksClient } from "./webhooks-client";
import { getServerTranslations } from "@/lib/i18n/server";

export async function generateMetadata() {
  const { t } = await getServerTranslations();
  return {
    title: t("webhooks.metadata.title"),
    description: t("webhooks.metadata.description"),
  };
}

export default function WebhooksPage() {
  return <WebhooksClient />;
}

namespace ConsoleCaptureStudio;

internal static class FirstPreviewNotice
{
    internal const string Version = "preview-refund-2";
    internal const int RefundMinutes = 30;
    internal const string ReportingText = "When the first activated preview is ready for Play, the app reports it to the license service. "
        + "The service records one confirmed time per order, along with the app and reminder versions, to help assess change-of-mind refunds. "
        + "The app may retry delivery if it cannot connect. Console picture and sound stay on your PC.";
    internal const string Text = "Opening the activated preview starts your 30-minute change-of-mind refund window. "
        + "The clock keeps running even if you close the app. Your legal rights still apply.\n\n" + ReportingText;
}

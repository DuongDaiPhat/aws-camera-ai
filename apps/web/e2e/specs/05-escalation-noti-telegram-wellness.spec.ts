import { test, expect, qaName } from '../fixtures/auth.fixture';
import { SidebarNav } from '../pages';
import { EscalationSettingsPage } from '../pages/escalation-settings.page';
import { TelegramNotiPage } from '../pages/telegram-noti.page';
import { WellnessPage } from '../pages/wellness.page';

test.describe('Cụm 5 (Sỹ) — Escalation, Notification Cloud (SNS), Telegram QR/Group & M5 Wellness', () => {
  test('E2E-C5-001: tải danh sách EscalationRulesSection và mở hướng dẫn xử lý cảnh báo', async ({
    caregiverAPage,
  }) => {
    const settings = new EscalationSettingsPage(caregiverAPage);
    await settings.gotoCaregiverSettings();
    await settings.waitForRulesLoaded();

    const eventTypes = await settings.getAllRuleEventTypes();
    expect(eventTypes.length).toBeGreaterThan(0);

    const policySummary = settings.rulesSection.getByText('Hệ thống xử lý cảnh báo như thế nào?');
    await expect(policySummary).toBeVisible();
    await policySummary.click();
    await expect(settings.rulesSection.getByText('Chưa đủ tin cậy:')).toBeVisible();
  });

  test('E2E-C5-002: chỉnh T_wait hợp lệ trong EscalationWaitControl, lưu, reload giữ giá trị và khôi phục gốc', async ({
    caregiverAPage,
  }) => {
    const settings = new EscalationSettingsPage(caregiverAPage);
    await settings.gotoCaregiverSettings();

    const eventTypes = await settings.getAllRuleEventTypes();
    const targetType = eventTypes.find((t) => t !== 'WELLNESS_TIMEOUT') ?? eventTypes[0];
    expect(targetType).toBeTruthy();

    const original = await settings.readRuleValues(targetType!);
    const originalWait = Number(original.tWaitSeconds);
    const updatedWait = originalWait >= 3590 ? originalWait - 10 : originalWait + 10;

    try {
      await settings.tWaitInput(targetType!).fill(String(updatedWait));
      await expect(
        settings.ruleCard(targetType!).getByText(/Chưa áp dụng — bấm “Lưu thay đổi”/),
      ).toBeVisible();
      await expect(settings.saveRuleButton(targetType!)).toBeEnabled();

      await settings.saveRuleAndWait(targetType!);

      // Reload & navigate back to settings to verify persistence
      await caregiverAPage.reload();
      await settings.sidebar.waitForReady();
      await settings.sidebar.goTo('settings', 'Cài đặt cảnh báo');
      await settings.waitForRulesLoaded();

      const afterReload = await settings.readRuleValues(targetType!);
      expect(Number(afterReload.tWaitSeconds)).toBe(updatedWait);
    } finally {
      // Always restore original T_wait value on Staging
      await settings.expandRule(targetType!);
      const currentVal = Number(await settings.tWaitInput(targetType!).inputValue());
      if (currentVal !== originalWait) {
        await settings.tWaitInput(targetType!).fill(String(originalWait));
        await settings.saveRuleAndWait(targetType!);
      }
    }
  });

  test('E2E-C5-003: kiểm tra giá trị biên (BVA) T_wait/T_low và nút Hủy hoàn tác draft', async ({
    caregiverAPage,
  }) => {
    const settings = new EscalationSettingsPage(caregiverAPage);
    await settings.gotoCaregiverSettings();

    const eventTypes = await settings.getAllRuleEventTypes();
    const targetType = eventTypes.find((t) => t !== 'WELLNESS_TIMEOUT') ?? eventTypes[0];
    expect(targetType).toBeTruthy();

    const original = await settings.readRuleValues(targetType!);
    const card = settings.ruleCard(targetType!);

    // Lower boundary violation: T_wait = 0 (< 1)
    await settings.tWaitInput(targetType!).fill('0');
    await expect(
      card
        .getByRole('alert')
        .filter({ hasText: 'Thời gian chờ phải là số nguyên từ 1 đến 3600 giây.' }),
    ).toBeVisible();
    await expect(settings.saveRuleButton(targetType!)).toBeDisabled();

    // Upper boundary violation: T_wait = 3601 (> 3600)
    await settings.tWaitInput(targetType!).fill('3601');
    await expect(
      card
        .getByRole('alert')
        .filter({ hasText: 'Thời gian chờ phải là số nguyên từ 1 đến 3600 giây.' }),
    ).toBeVisible();
    await expect(settings.saveRuleButton(targetType!)).toBeDisabled();

    // Threshold violation: T_low > T_high (only for rules with thresholds)
    if (original.tLow !== null && original.tHigh !== null) {
      await settings.tWaitInput(targetType!).fill(original.tWaitSeconds);
      await settings.tLowInput(targetType!).fill('0.95');
      await settings.tHighInput(targetType!).fill('0.50');
      await expect(
        card.getByRole('alert').filter({
          hasText:
            'Ngưỡng thấp (T_low) phải nằm trong khoảng 0–1 và nhỏ hơn hoặc bằng ngưỡng cao (T_high).',
        }),
      ).toBeVisible();
      await expect(settings.saveRuleButton(targetType!)).toBeDisabled();
    }

    // Cancel restores original draft values
    await settings.cancelRuleButton(targetType!).click();
    await expect(settings.tWaitInput(targetType!)).toHaveValue(original.tWaitSeconds);
    if (original.tLow !== null) {
      await expect(settings.tLowInput(targetType!)).toHaveValue(original.tLow);
    }
  });

  test('E2E-C5-004: phản hồi sự kiện Escalation (đóng sự kiện khẩn cấp SOS) và ghi chú xử lý', async ({
    caregiverAPage,
    viewerPage,
  }) => {
    const viewerSidebar = new SidebarNav(viewerPage);
    await viewerSidebar.gotoDashboard();

    // Trigger a controlled SOS from Viewer so Caregiver has an active ESCALATED event to close
    const sosButton = viewerPage.getByRole('button', { name: /Yêu cầu trợ giúp|SOS/i }).first();
    await expect(sosButton).toBeVisible();

    const sosResponsePromise = viewerPage.waitForResponse(
      (res) => res.url().includes('/events/sos') && res.request().method() === 'POST',
    );
    await sosButton.click();
    const sosResponse = await sosResponsePromise;
    expect(sosResponse.ok()).toBeTruthy();

    const caregiverSidebar = new SidebarNav(caregiverAPage);
    await caregiverSidebar.gotoDashboard();
    await caregiverSidebar.goTo('events', 'Thông báo');

    // Open the newest ESCALATED or NOTIFIED row in NotificationInbox
    const firstActionableRow = caregiverAPage
      .locator('li button')
      .filter({
        has: caregiverAPage.locator('[data-status="ESCALATED"], [data-status="NOTIFIED"]'),
      })
      .first();
    await expect(firstActionableRow).toBeVisible();
    await firstActionableRow.click();

    const dialog = caregiverAPage.getByRole('dialog');
    await expect(dialog).toBeVisible();

    const noteInput = dialog.getByLabel('Ghi chú xử lý');
    if ((await noteInput.count()) > 0) {
      await noteInput.fill(qaName('[QA-SY]', 'Đã kiểm tra an toàn'));
    }

    const closeEmergencyBtn = dialog.getByRole('button', { name: 'Đóng sự kiện khẩn cấp' });
    const imOkBtn = dialog.getByRole('button', { name: 'Tôi ổn (An toàn)' });

    if ((await closeEmergencyBtn.count()) > 0) {
      const closeRes = caregiverAPage.waitForResponse(
        (res) => res.url().includes('/events/') && res.request().method() === 'POST',
      );
      await closeEmergencyBtn.click();
      expect((await closeRes).ok()).toBeTruthy();
    } else if ((await imOkBtn.count()) > 0) {
      const okRes = caregiverAPage.waitForResponse(
        (res) => res.url().includes('/events/') && res.request().method() === 'POST',
      );
      await imOkBtn.click();
      expect((await okRes).ok()).toBeTruthy();
    } else {
      test.skip(true, 'Sự kiện mới nhất không ở trạng thái NOTIFIED/ESCALATED để thao tác');
    }

    await expect(dialog).toHaveCount(0);
  });

  test('E2E-C5-005: AlertDeliverySettings hiển thị Email & Phone và chặn email sai định dạng', async ({
    caregiverAPage,
  }) => {
    const settings = new EscalationSettingsPage(caregiverAPage);
    await settings.gotoCaregiverSettings();
    await settings.waitForEmailFormLoaded();
    await settings.waitForPhoneFormLoaded();

    await expect(settings.emailCard.locator('[role="status"]').first()).toBeVisible();
    await expect(settings.phoneCard.locator('[role="status"]').first()).toBeVisible();

    // Invalid email format must fail HTML5 validation without sending PUT
    await settings.emailInput.fill('khong-phai-email');
    const isValid = await settings.emailInput.evaluate((input) =>
      (input as HTMLInputElement).checkValidity(),
    );
    expect(isValid).toBe(false);
  });

  test('E2E-C5-006: AlertDeliverySettings hiển thị đồng thời email pending và giữ verified email cũ tới khi confirm', async ({
    caregiverAPage,
  }) => {
    const verifiedEmail = 'verified-qa-sy@example.com';
    const pendingEmail = 'pending-qa-sy@example.com';

    // Intercept only the alert-delivery email endpoint to verify UI contract without spamming real SNS
    await caregiverAPage.route('**/api/v1/account/alert-delivery/email', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            available: true,
            enabled: true,
            status: 'VERIFIED',
            email: verifiedEmail,
            accountEmail: verifiedEmail,
            confirmationSent: false,
            pendingEmail: null,
            pendingConfirmationSent: false,
          }),
        });
        return;
      }
      if (route.request().method() === 'PUT') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            available: true,
            enabled: true,
            status: 'VERIFIED',
            email: verifiedEmail,
            accountEmail: verifiedEmail,
            confirmationSent: false,
            pendingEmail,
            pendingConfirmationSent: true,
          }),
        });
        return;
      }
      await route.continue();
    });

    try {
      const settings = new EscalationSettingsPage(caregiverAPage);
      await settings.gotoCaregiverSettings();
      await settings.waitForEmailFormLoaded();

      await expect(settings.emailCard).toContainText(`Đã bật email cho ${verifiedEmail}`);
      await settings.emailInput.fill(pendingEmail);
      await settings.saveEmailButton.click();

      await expect(settings.emailCard).toContainText(
        `Đã gửi thư xác nhận tới ${pendingEmail}. Email hiện tại (${verifiedEmail}) vẫn nhận cảnh báo cho đến khi bạn xác nhận.`,
      );
      await expect(settings.emailCard).toContainText(
        `Đang chờ xác nhận đổi sang ${pendingEmail} (email ${verifiedEmail} vẫn nhận cảnh báo cho đến khi bạn xác nhận).`,
      );
    } finally {
      await caregiverAPage.unroute('**/api/v1/account/alert-delivery/email');
    }
  });

  test('E2E-C5-007: Viewer xem được AlertDeliverySettings cá nhân nhưng không thấy EscalationRulesSection của hộ', async ({
    viewerPage,
  }) => {
    const settings = new EscalationSettingsPage(viewerPage);
    await settings.gotoViewerSettings();
    await settings.waitForEmailFormLoaded();
    await settings.waitForPhoneFormLoaded();

    await expect(settings.rulesSection).toHaveCount(0);
  });

  test('E2E-C5-008: TelegramQrPanel cá nhân tạo mã QR join_, kiểm tra cooldown làm mới và đóng panel', async ({
    caregiverAPage,
  }) => {
    const telegram = new TelegramNotiPage(caregiverAPage);
    await telegram.gotoTelegramSettings();

    const panel = await telegram.openPersonalQr();
    if (!panel) {
      // Rate-limited within 60s window from a prior run; cooldown alert already verified
      return;
    }

    const firstCommand = await telegram.expectQrPanelValid(panel, 'join_');
    expect(firstCommand.length).toBeGreaterThan('/start join_'.length);

    const refreshResult = await telegram.refreshQr(panel);
    if (refreshResult === 'refreshed') {
      const refreshedCommand = await telegram.expectQrPanelValid(panel, 'join_');
      expect(refreshedCommand).toMatch(/^\/start join_[A-Za-z0-9_-]+$/);
    }

    await telegram.closeQr(panel);
  });

  test('E2E-C5-009: TelegramQrPanel nhóm gia đình tạo mã QR grp_ (không hủy nhóm thật)', async ({
    caregiverAPage,
  }) => {
    const telegram = new TelegramNotiPage(caregiverAPage);
    await telegram.gotoTelegramSettings();

    const panel = await telegram.openFamilyGroupQr();
    if (!panel) {
      return;
    }
    await telegram.expectQrPanelValid(panel, 'grp_');
    await telegram.closeQr(panel);
  });

  test('E2E-C5-010: FamilyView hiển thị thành viên gia đình và CRUD liên hệ khẩn cấp với cleanup [QA-SY]', async ({
    caregiverAPage,
  }) => {
    const telegram = new TelegramNotiPage(caregiverAPage);
    await telegram.gotoFamily();

    await expect(telegram.emergencyContactsSection).toBeVisible();

    // Only run emergency contact CRUD if household has not hit the 3-contact limit
    const canAdd = await telegram.addContactButton.isEnabled();
    if (!canAdd) {
      await expect(telegram.emergencyContactsSection).toContainText(/Liên hệ khẩn cấp/);
      return;
    }

    const contactName = qaName('[QA-SY]', 'Contact');
    try {
      await telegram.addContactButton.click();
      const contactForm = telegram.emergencyContactsSection.locator('form');
      await expect(contactForm).toBeVisible();
      await contactForm.locator('input[name="name"]').fill(contactName);
      await contactForm.locator('input[name="phone"]').fill('0901234567');

      const saveRes = caregiverAPage.waitForResponse(
        (res) =>
          res.url().includes('/contacts') && ['POST', 'PUT'].includes(res.request().method()),
      );
      await contactForm.locator('button[type="submit"]').click();
      expect((await saveRes).ok()).toBeTruthy();

      await expect(telegram.emergencyContactsSection).toContainText(contactName);
    } finally {
      const contactRow = telegram.emergencyContactsSection
        .locator('div')
        .filter({ hasText: contactName })
        .first();
      if ((await contactRow.count()) > 0) {
        await contactRow.getByRole('button', { name: 'Xóa', exact: true }).click();
        const confirmBtn = caregiverAPage.getByRole('button', {
          name: 'Xác nhận xóa',
          exact: true,
        });
        await expect(confirmBtn).toBeVisible();
        const delRes = caregiverAPage.waitForResponse(
          (res) => res.url().includes('/contacts') && res.request().method() === 'DELETE',
        );
        await confirmBtn.click();
        expect((await delRes).ok()).toBeTruthy();
        await expect(telegram.emergencyContactsSection).not.toContainText(contactName);
      }
    }
  });

  test('E2E-C5-011: WellnessView CRUD lịch kiểm tra an toàn [QA-SY], reload giữ dữ liệu và cleanup sạch', async ({
    caregiverAPage,
  }) => {
    const wellness = new WellnessPage(caregiverAPage);
    await wellness.goto();

    const residents = await wellness.getAvailableResidentValues();
    if (residents.length === 0) {
      await expect(
        wellness.form.getByText(
          'Cần đăng ký khuôn mặt và liên kết tài khoản người được giám sát trong hộ trước khi tạo lịch.',
        ),
      ).toBeVisible();
      test.skip(true, 'Hộ Staging chưa có người được giám sát liên kết khuôn mặt để tạo lịch');
      return;
    }

    const scheduleName = qaName('[QA-SY]', 'Wellness');
    const renamedSchedule = `${scheduleName} Edited`;

    try {
      await wellness.createSchedule({
        residentUserId: residents[0]!,
        name: scheduleName,
        checkAt: '09:30',
        lookbackHours: 4,
        graceSeconds: 300,
        isEnabled: false,
      });

      await wellness.updateScheduleName(scheduleName, renamedSchedule);

      // Reload & navigate back to WellnessView to confirm persistence
      await caregiverAPage.reload();
      await wellness.sidebar.waitForReady();
      await wellness.sidebar.goTo('wellness', /Kiểm tra (an toàn|sức khỏe)/);
      await expect(wellness.scheduleCard(renamedSchedule)).toBeVisible();
    } finally {
      await wellness.deleteScheduleIfPresent(renamedSchedule);
      await wellness.deleteScheduleIfPresent(scheduleName);
    }
  });

  test('E2E-C5-012: WellnessView chặn lưu khi bỏ chọn tất cả ngày và Viewer không thấy tab wellness/family', async ({
    caregiverAPage,
    viewerPage,
  }) => {
    const wellness = new WellnessPage(caregiverAPage);
    await wellness.goto();

    // Uncheck all 7 day checkboxes -> Save button must be disabled
    const dayLabels = ['Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7', 'Chủ nhật'];
    for (const label of dayLabels) {
      const box = wellness.form.getByLabel(label, { exact: true });
      if (await box.isChecked()) {
        await box.uncheck();
      }
    }
    await expect(wellness.saveButton).toBeDisabled();

    // Verify RBAC: Viewer does not have wellness or family nav tabs
    const viewerSidebar = new SidebarNav(viewerPage);
    await viewerSidebar.gotoDashboard();
    await viewerSidebar.expectHiddenNavIds(['wellness', 'family']);
  });
});

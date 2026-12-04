package io.github.chenleo7.splayerfix.media;

import android.content.ComponentName;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.Bundle;
import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;
import com.getcapacitor.JSObject;
import com.getcapacitor.JSArray;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.common.util.concurrent.FutureCallback;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import java.util.ArrayDeque;
import java.util.Iterator;
import java.util.concurrent.Executor;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(name = "SPlayerMedia")
public final class SPlayerMediaPlugin extends Plugin {

    private final Handler progressHandler = new Handler(Looper.getMainLooper());
    private ListenableFuture<MediaController> controllerFuture;
    private MediaController controller;
    private boolean wasPlaying;
    private boolean navigationReceiverRegistered;
    private final ArrayDeque<PendingSeek> pendingSeeks = new ArrayDeque<>();

    private final BroadcastReceiver navigationReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            String direction = intent.getStringExtra(PlaybackService.EXTRA_DIRECTION);
            if (direction == null) return;
            JSObject data = new JSObject();
            data.put("direction", direction);
            notifyListeners("navigation", data);
        }
    };

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onPlaybackStateChanged(int playbackState) {
            if (playbackState == Player.STATE_BUFFERING) {
                emitEvent("waiting");
            } else if (playbackState == Player.STATE_READY) {
                emitEvent("canplay");
            } else if (playbackState == Player.STATE_ENDED) {
                emitEvent("ended");
            }
            emitState();
        }

        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            if (isPlaying != wasPlaying) {
                wasPlaying = isPlaying;
                emitEvent(isPlaying ? "play" : "pause");
            }
            emitState();
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            JSObject data = createState("error");
            data.put("errorCode", error.errorCode);
            data.put("message", error.getMessage());
            notifyListeners("playbackEvent", data);
        }

        @Override
        public void onMediaItemTransition(MediaItem mediaItem, int reason) {
            if (mediaItem == null) return;
            notifyListeners("playbackEvent", createState("mediaitemtransition"));
        }

        @Override
        public void onPositionDiscontinuity(
            @NonNull Player.PositionInfo oldPosition,
            @NonNull Player.PositionInfo newPosition,
            int reason
        ) {
            if (
                (reason != Player.DISCONTINUITY_REASON_SEEK && reason != Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) ||
                pendingSeeks.isEmpty()
            ) return;
            PendingSeek matched = findClosestPendingSeek(newPosition.positionMs);
            while (!pendingSeeks.isEmpty()) {
                PendingSeek removed = pendingSeeks.removeFirst();
                if (removed == matched) break;
            }
            JSObject data = createState("seeked");
            data.put("positionMs", Math.max(0L, newPosition.positionMs));
            data.put("seekId", matched.id);
            data.put("requestedPositionMs", matched.positionMs);
            notifyListeners("playbackEvent", data);
        }
    };

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            emitState();
            progressHandler.postDelayed(this, 500);
        }
    };

    @Override
    public void load() {
        ContextCompat.registerReceiver(
            getContext(),
            navigationReceiver,
            new IntentFilter(PlaybackService.ACTION_NAVIGATION),
            ContextCompat.RECEIVER_NOT_EXPORTED
        );
        navigationReceiverRegistered = true;
        progressHandler.post(progressRunnable);
    }

    private void connectController(PluginCall pendingCall) {
        if (controller != null) {
            if (pendingCall != null) pendingCall.resolve();
            return;
        }
        if (controllerFuture != null) {
            if (pendingCall != null) pendingCall.reject("播放器正在初始化，请稍后重试");
            return;
        }
        SessionToken token = new SessionToken(
            getContext(),
            new ComponentName(getContext(), PlaybackService.class)
        );
        controllerFuture = new MediaController.Builder(getContext(), token)
            .setApplicationLooper(Looper.getMainLooper())
            .buildAsync();
        Executor executor = ContextCompat.getMainExecutor(getContext());
        Futures.addCallback(
            controllerFuture,
            new FutureCallback<MediaController>() {
                @Override
                public void onSuccess(MediaController result) {
                    controller = result;
                    wasPlaying = result.isPlaying();
                    result.addListener(playerListener);
                    emitState();
                    if (pendingCall != null) pendingCall.resolve();
                }

                @Override
                public void onFailure(@NonNull Throwable error) {
                    controllerFuture = null;
                    if (pendingCall != null) {
                        pendingCall.reject("无法连接 Android 播放服务", new Exception(error));
                    }
                }
            },
            executor
        );
    }

    private boolean requireController(PluginCall call) {
        if (controller == null) {
            call.reject("Android 播放服务尚未就绪");
            connectController(null);
            return false;
        }
        return true;
    }

    private void runWithController(PluginCall call, Runnable action) {
        progressHandler.post(() -> {
            if (!requireController(call)) return;
            try {
                action.run();
                call.resolve();
            } catch (RuntimeException error) {
                call.reject("Android 播放操作失败", error);
            }
        });
    }

    @PluginMethod
    public void initialize(PluginCall call) {
        progressHandler.post(() -> connectController(call));
    }

    @PluginMethod
    public void loadMedia(PluginCall call) {
        runWithController(call, () -> {
            JSObject item = call.getObject("item");
            if (item == null) throw new IllegalArgumentException("缺少媒体信息");
            MediaItem mediaItem = createMediaItem(item);
            boolean autoPlay = call.getBoolean("autoPlay", true);
            long positionMs = Math.max(0L, Math.round(call.getDouble("positionMs", 0.0)));
            emitEvent("loadstart");
            pendingSeeks.clear();
            controller.setMediaItem(mediaItem);
            controller.prepare();
            if (positionMs > 0) controller.seekTo(positionMs);
            if (autoPlay) controller.play();
        });
    }

    @PluginMethod
    public void appendMediaItems(PluginCall call) {
        runWithController(call, () -> {
            JSArray items = call.getArray("items");
            if (items == null) throw new IllegalArgumentException("缺少媒体队列");
            List<MediaItem> mediaItems = new ArrayList<>();
            for (int index = 0; index < items.length(); index++) {
                try {
                    JSONObject item = items.getJSONObject(index);
                    mediaItems.add(createMediaItem(item));
                } catch (JSONException error) {
                    throw new IllegalArgumentException("媒体队列格式错误", error);
                }
            }
            if (!mediaItems.isEmpty()) controller.addMediaItems(mediaItems);
        });
    }

    @PluginMethod
    public void setRepeatMode(PluginCall call) {
        runWithController(call, () -> {
            String mode = call.getString("mode", "off");
            if ("one".equals(mode)) {
                controller.setRepeatMode(Player.REPEAT_MODE_ONE);
            } else if ("all".equals(mode)) {
                controller.setRepeatMode(Player.REPEAT_MODE_ALL);
            } else {
                controller.setRepeatMode(Player.REPEAT_MODE_OFF);
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        runWithController(call, () -> controller.play());
    }

    @PluginMethod
    public void pause(PluginCall call) {
        runWithController(call, () -> controller.pause());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        runWithController(call, () -> {
            pendingSeeks.clear();
            controller.stop();
            controller.clearMediaItems();
            emitEvent("emptied");
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        runWithController(call, () -> {
            if (!controller.isCommandAvailable(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)) {
                throw new IllegalStateException("当前音源不支持跳转播放进度");
            }
            long positionMs = Math.max(0L, Math.round(call.getDouble("positionMs", 0.0)));
            long seekId = Math.max(0L, Math.round(call.getDouble("seekId", 0.0)));
            pendingSeeks.addLast(new PendingSeek(seekId, positionMs));
            JSObject data = createState("seeking");
            data.put("seekId", seekId);
            data.put("requestedPositionMs", positionMs);
            notifyListeners("playbackEvent", data);
            controller.seekTo(positionMs);
        });
    }

    @PluginMethod
    public void clearPendingSeek(PluginCall call) {
        long seekId = Math.max(0L, Math.round(call.getDouble("seekId", 0.0)));
        progressHandler.post(() -> {
            pendingSeeks.removeIf(seek -> seek.id <= seekId);
            call.resolve();
        });
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        runWithController(call, () -> {
            double value = call.getDouble("value", 1.0);
            controller.setVolume((float) Math.max(0.0, Math.min(1.0, value)));
        });
    }

    @PluginMethod
    public void setRate(PluginCall call) {
        runWithController(call, () -> {
            double value = call.getDouble("value", 1.0);
            controller.setPlaybackSpeed((float) Math.max(0.25, Math.min(4.0, value)));
        });
    }

    @PluginMethod
    public void getState(PluginCall call) {
        progressHandler.post(() -> {
            if (!requireController(call)) return;
            call.resolve(createState("state"));
        });
    }

    private JSObject createState(String event) {
        JSObject data = new JSObject();
        data.put("event", event);
        if (controller == null) {
            data.put("positionMs", 0);
            data.put("durationMs", 0);
            data.put("isPlaying", false);
            data.put("playbackState", Player.STATE_IDLE);
            return data;
        }
        data.put("positionMs", Math.max(0L, controller.getCurrentPosition()));
        data.put("durationMs", Math.max(0L, controller.getDuration()));
        data.put("isPlaying", controller.isPlaying());
        data.put("playWhenReady", controller.getPlayWhenReady());
        data.put("playbackState", controller.getPlaybackState());
        MediaItem currentItem = controller.getCurrentMediaItem();
        if (currentItem != null) {
            data.put("mediaId", currentItem.mediaId);
            Bundle extras = currentItem.mediaMetadata.extras;
            if (extras != null && extras.containsKey("queueIndex")) {
                data.put("queueIndex", extras.getInt("queueIndex"));
            }
        }
        return data;
    }

    private MediaItem createMediaItem(JSONObject item) {
        String url = item.optString("url", "");
        if (url.trim().isEmpty()) throw new IllegalArgumentException("播放地址为空");
        String id = item.optString("id", url);
        Bundle extras = new Bundle();
        if (item.has("queueIndex")) extras.putInt("queueIndex", item.optInt("queueIndex", -1));
        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
            .setTitle(item.optString("title", "未知歌曲"))
            .setArtist(item.optString("artist", "未知歌手"))
            .setAlbumTitle(item.optString("album", "未知专辑"))
            .setExtras(extras);
        String artworkUrl = item.optString("artworkUrl", "");
        if (!artworkUrl.trim().isEmpty()) metadata.setArtworkUri(Uri.parse(artworkUrl));
        return new MediaItem.Builder()
            .setMediaId(id)
            .setUri(Uri.parse(url))
            .setMediaMetadata(metadata.build())
            .build();
    }

    private void emitEvent(String event) {
        notifyListeners("playbackEvent", createState(event));
    }

    private void emitState() {
        if (controller != null) notifyListeners("playbackEvent", createState("timeupdate"));
    }

    private PendingSeek findClosestPendingSeek(long positionMs) {
        PendingSeek closest = pendingSeeks.getFirst();
        long closestDistance = Math.abs(closest.positionMs - positionMs);
        Iterator<PendingSeek> iterator = pendingSeeks.iterator();
        while (iterator.hasNext()) {
            PendingSeek candidate = iterator.next();
            long distance = Math.abs(candidate.positionMs - positionMs);
            if (distance < closestDistance) {
                closest = candidate;
                closestDistance = distance;
            }
        }
        return closest;
    }

    @Override
    protected void handleOnDestroy() {
        progressHandler.removeCallbacks(progressRunnable);
        if (navigationReceiverRegistered) {
            getContext().unregisterReceiver(navigationReceiver);
            navigationReceiverRegistered = false;
        }
        if (controller != null) {
            controller.removeListener(playerListener);
            controller = null;
        }
        if (controllerFuture != null) {
            MediaController.releaseFuture(controllerFuture);
            controllerFuture = null;
        }
        super.handleOnDestroy();
    }

    private static final class PendingSeek {

        final long id;
        final long positionMs;

        PendingSeek(long id, long positionMs) {
            this.id = id;
            this.positionMs = positionMs;
        }
    }
}

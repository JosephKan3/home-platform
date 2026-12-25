# Stands in for the app's source in CI synth and tests. It can't be built, so it
# can't be deployed over the real app by mistake.
FROM public.ecr.aws/docker/library/busybox:stable
RUN echo "Placeholder image. Deploy without -c vtonPlaceholder=true." && exit 1
